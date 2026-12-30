import { builtinModules } from 'node:module';
import { transitiveClosure } from './source-scanner.mjs';

export const PURE_LEAF_AND_LAB_MODULES = [
  'src/types.ts',
  'src/errors.ts',
  'src/ip-classifier.ts',
  'src/url-identity.ts',
  'src/url-policy.ts',
  'src/safety-policy.ts',
  'src/safety-policy-core.ts',
  'src/redact.ts',
  'src/compact.ts',
  'src/mcp-format.ts',
  'src/cache-key.ts',
  'src/gpu-lab.ts',
  'src/gpu-lab/launch.ts',
  'src/gpu-lab/gpu-info.ts',
  'src/gpu-lab/canvas.ts',
  'src/design-audit.ts',
  'src/perf-audit.ts',
];

const ORCHESTRATION_LAYERS = new Set([
  'src/browser.ts',
  'src/mcp.ts',
  'src/commands.ts',
  'src/cli.ts',
  'src/mcp-stdio.ts',
  'src/runner.ts',
]);

const WORKERS_FORBIDDEN_MODULES = [
  'playwright-core',
  'src/secure-fs.ts',
  'src/sqlite-store.ts',
  'node:sqlite',
  'sqlite',
  'node:child_process',
  'child_process',
  'node:module',
  'module',
  'node:fs',
  'fs',
  'node:fs/promises',
  'fs/promises',
  'src/cli.ts',
  'src/mcp-stdio.ts',
];

const NODE_BUILTIN_SET = new Set(
  builtinModules.flatMap(name => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])),
);

const FALLBACK_DESCRIPTION_RE = /^Execute native Playwright .+ on the selected browser session\. No model call\.$/;

function isNodeBuiltin(spec) {
  return spec.startsWith('node:') || NODE_BUILTIN_SET.has(spec);
}

function unresolvedInClosure(importGraph, closure, allowlist = new Set()) {
  const hits = [];
  for (const mod of closure) {
    if (allowlist.has(mod)) continue;
    for (const entry of importGraph.unresolvedDynamic.get(mod) ?? []) {
      hits.push(`${entry.file}:${entry.line} ${entry.kind}(${entry.expression})`);
    }
  }
  return hits;
}

export function checkWorkersBoundary(importGraph, allowlist = new Set()) {
  const closure = transitiveClosure(importGraph.runtime, 'src/workers.ts');
  const violations = [];
  for (const forbidden of WORKERS_FORBIDDEN_MODULES) {
    if (closure.has(forbidden)) {
      violations.push(`src/workers.ts transitively reaches forbidden module ${forbidden}`);
    }
  }
  for (const dep of closure) {
    if (dep.startsWith('playwright-core/')) {
      violations.push(`src/workers.ts transitively reaches forbidden subpath ${dep}`);
    }
  }
  for (const unresolved of unresolvedInClosure(importGraph, closure, allowlist)) {
    violations.push(`src/workers.ts transitively reaches unresolved dynamic import: ${unresolved}`);
  }
  return violations;
}

export function checkDomBundlePurity(importGraph, allowlist = new Set()) {
  const closure = transitiveClosure(importGraph.runtime, 'src/dom.ts');
  const violations = [];
  for (const dep of closure) {
    if (isNodeBuiltin(dep)) violations.push(`src/dom.ts transitively reaches Node builtin ${dep}`);
    if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`src/dom.ts transitively reaches ${dep}`);
  }
  for (const unresolved of unresolvedInClosure(importGraph, closure, allowlist)) {
    violations.push(`src/dom.ts transitively reaches unresolved dynamic import: ${unresolved}`);
  }
  return violations;
}

const PLAYWRIGHT_TEST_RE = /^(?:@playwright\/test|playwright\/test)(?:\/|$)/;
const OPTIONAL_SDK_RE = /^@typesafe-ai\/sdk(?:\/|$)/;

export function checkLayerBoundaries(importGraph, leafModules = PURE_LEAF_AND_LAB_MODULES, allowlist = new Set()) {
  const violations = [];
  for (const mod of leafModules) {
    const closure = transitiveClosure(importGraph.runtime, mod);
    for (const unresolved of unresolvedInClosure(importGraph, closure, allowlist)) {
      violations.push(`${mod} transitively reaches unresolved dynamic import: ${unresolved}`);
    }
    closure.delete(mod);
    for (const dep of closure) {
      if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`${mod} ->* ${dep}`);
    }
  }
  return violations;
}

export function checkTraceIsolation(importGraph, traceEntries, allowlist = new Set()) {
  const entries =
    traceEntries ??
    [...importGraph.all.keys()].filter(file => file === 'src/trace.ts' || file.startsWith('src/trace/'));
  const violations = [];
  for (const entry of entries) {
    const closure = transitiveClosure(importGraph.all, entry);
    for (const dep of closure) {
      if (PLAYWRIGHT_TEST_RE.test(dep)) {
        violations.push(`${entry} transitively reaches forbidden test runner ${dep}`);
      }
    }
    for (const unresolved of unresolvedInClosure(importGraph, closure, allowlist)) {
      violations.push(`${entry} transitively reaches unresolved dynamic import: ${unresolved}`);
    }
  }
  return violations;
}

export function checkOptionalSdkIsolation(srcGraph, dtsGraph) {
  const violations = [];
  for (const [file, deps] of srcGraph.all.entries()) {
    if (file === 'src/decision.ts') continue;
    for (const dep of deps) {
      if (OPTIONAL_SDK_RE.test(dep)) {
        violations.push(`Only src/decision.ts may import optional SDK (${file} -> ${dep})`);
      }
    }
  }
  for (const [file, deps] of dtsGraph.all.entries()) {
    for (const dep of deps) {
      if (OPTIONAL_SDK_RE.test(dep)) {
        violations.push(`Emitted declaration must not reference optional SDK (${file} -> ${dep})`);
      }
    }
  }
  return violations;
}

export const REDACTION_REQUIRED_CALLERS = [
  'src/cli.ts',
  'src/report.ts',
  'src/trajectory.ts',
  'src/mcp.ts',
  'src/stdio.ts',
  'src/mcp-format.ts',
  'src/node-stores.ts',
  'src/sqlite-store.ts',
  'src/cache-key.ts',
  'src/errors.ts',
  'src/codegen.ts',
  'src/session-worker.ts',
  'src/trace/runner.ts',
];

export function checkRedactionWiring(importGraph, requiredCallers = REDACTION_REQUIRED_CALLERS) {
  const violations = [];
  for (const caller of requiredCallers) {
    const deps = importGraph.runtime.get(caller);
    if (!deps || !deps.includes('src/redact.ts')) {
      violations.push(`${caller} must import src/redact.ts for output/persistence redaction`);
    }
  }
  const redactDeps = transitiveClosure(importGraph.runtime, 'src/redact.ts');
  redactDeps.delete('src/redact.ts');
  for (const dep of redactDeps) {
    if (isNodeBuiltin(dep)) violations.push(`src/redact.ts must remain pure leaf without Node builtin ${dep}`);
    if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`src/redact.ts must not import orchestration module ${dep}`);
  }
  return violations;
}

export function checkNodeEntrypointRuntimeWiring(importGraph, exportsMap) {
  const violations = [];
  if (!exportsMap || typeof exportsMap !== 'object') {
    return ['package.json#exports must be an object'];
  }
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (subpath === './workers') continue;
    const importPath = typeof target === 'string' ? target : target?.import;
    if (typeof importPath !== 'string') continue;
    const normalized = importPath.replace(/^\.\//, '');
    const match = /^dist\/(.+)\.js$/.exec(normalized);
    if (!match) continue;
    const srcEntry = `src/${match[1]}.ts`;
    if (srcEntry === 'src/workers.ts') continue;
    const closure = transitiveClosure(importGraph.runtime, srcEntry);
    if (closure.has('src/browser.ts') && !closure.has('src/browser/node-runtime.ts')) {
      violations.push(
        `${subpath} (${srcEntry}) transitively reaches src/browser.ts without src/browser/node-runtime.ts`,
      );
    }
  }
  return violations;
}

export function checkPackageFilesPolicy(files) {
  const violations = [];
  if (!Array.isArray(files) || files.length === 0) {
    return ['package.json#files must be a non-empty array'];
  }
  let hasPublicDocsEntry = false;
  for (const entry of files) {
    if (typeof entry !== 'string') {
      violations.push(`package.json#files entry must be a string, got ${typeof entry}`);
      continue;
    }
    const normalized = entry.replace(/^\.\//, '');
    if (normalized === 'docs' || normalized === 'docs/' || normalized === 'docs/**' || normalized === 'docs/**/*') {
      violations.push(`package.json#files must not pack docs wholesale (${entry}); use "docs/*.md"`);
    } else if (/^docs\/(?:plans|superpowers|releases)(?:\/|$)/.test(normalized)) {
      violations.push(`package.json#files must not pack internal docs path (${entry})`);
    } else if (/^docs\/[^/]+\.md$/.test(normalized) || normalized === 'docs/*.md') {
      hasPublicDocsEntry = true;
    } else if (normalized.startsWith('docs/')) {
      violations.push(`package.json#files must only include top-level docs/*.md entries, found (${entry})`);
    }
  }
  if (!hasPublicDocsEntry) {
    violations.push('package.json#files must explicitly include public top-level docs (e.g. "docs/*.md")');
  }
  return violations;
}

export function checkCommandContracts(schemas, descriptions) {
  const violations = [];
  const schemaNames = Object.keys(schemas).sort();
  const descNames = Object.keys(descriptions).sort();
  if (JSON.stringify(descNames) !== JSON.stringify(schemaNames)) {
    const missing = schemaNames.filter(n => !Object.hasOwn(descriptions, n));
    const extra = descNames.filter(n => !Object.hasOwn(schemas, n));
    violations.push(`commandDescriptions mismatch (missing: [${missing.join(', ')}], extra: [${extra.join(', ')}])`);
  }
  for (const name of schemaNames) {
    const desc = descriptions[name];
    if (typeof desc !== 'string' || desc.trim().length === 0) {
      violations.push(`empty description for ${name}`);
    } else if (FALLBACK_DESCRIPTION_RE.test(desc)) {
      violations.push(`fallback description detected for ${name}`);
    }
    if (typeof schemas[name]?.safeParse !== 'function') {
      violations.push(`invalid zod schema for ${name}`);
    }
  }
  return violations;
}

const DOM_GLOBAL_KEY_RE = /__jevDomV1/;
const DOM_GLOBAL_ACCESS_RE = /(?:globalThis|window|self|document)\s*(?:\.\s*JevDOM\b|\[\s*['"`]JevDOM['"`]\s*\])/;
const DOM_GLOBAL_DEFINE_RE = /Object\.defineProperty\(\s*(?:globalThis|window|self|document)\s*,\s*['"`](?:__jevDomV1|JevDOM)['"`]/;

export function checkDomRuntimeIsolation(filesWithSources) {
  const violations = [];
  for (const [file, source] of filesWithSources) {
    if (DOM_GLOBAL_KEY_RE.test(source)) {
      violations.push(`${file} must not reference main-world global __jevDomV1`);
    }
    if (DOM_GLOBAL_ACCESS_RE.test(source)) {
      violations.push(`${file} must not attach or read JevDOM on globalThis/window/self/document`);
    }
    if (DOM_GLOBAL_DEFINE_RE.test(source)) {
      violations.push(`${file} must not define JevDOM/__jevDomV1 on globalThis/window/self/document`);
    }
  }
  return violations;
}

const HARDCODED_CONTENTEDITABLE_SELECTOR_RE =
  /\[\s*contenteditable\s*=\s*(?:['"]?true['"]?|['"]?plaintext-only['"]?)\s*\]/i;

export function checkContentEditableSelectors(filesWithSources) {
  const violations = [];
  for (const [file, source] of filesWithSources) {
    if (HARDCODED_CONTENTEDITABLE_SELECTOR_RE.test(source)) {
      violations.push(
        `${file} must not hardcode [contenteditable="true"] or [contenteditable="plaintext-only"] selectors; use isContentEditable`,
      );
    }
  }
  return violations;
}

export function findUndescribedSchemaProperties(rootPath, schema) {
  const undescribed = [];
  const seenRefs = new Set();
  const resolveRef = (ref) => {
    if (!ref.startsWith('#/')) return undefined;
    let target = schema;
    for (const part of ref.slice(2).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))) {
      if (!target || typeof target !== 'object') return undefined;
      target = target[part];
    }
    return target && typeof target === 'object' ? target : undefined;
  };
  const walk = (node, currentPath) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.$ref === 'string') {
      const key = node.$ref;
      if (!seenRefs.has(key)) {
        seenRefs.add(key);
        const target = resolveRef(node.$ref);
        if (target) walk(target, currentPath);
      }
    }
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [key, propSchema] of Object.entries(node.properties)) {
        const propPath = `${currentPath}.${key}`;
        if (!propSchema || typeof propSchema !== 'object' || typeof propSchema.description !== 'string' || !propSchema.description.trim()) {
          undescribed.push(propPath);
        }
        walk(propSchema, propPath);
      }
    }
    if (node.items && typeof node.items === 'object') {
      if (Array.isArray(node.items)) {
        for (const [index, itemSchema] of node.items.entries()) walk(itemSchema, `${currentPath}[${index}]`);
      } else {
        walk(node.items, `${currentPath}[]`);
      }
    }
    if (node.additionalProperties && typeof node.additionalProperties === 'object' && !Array.isArray(node.additionalProperties)) {
      walk(node.additionalProperties, `${currentPath}.*`);
    }
    if (Array.isArray(node.prefixItems)) {
      for (const [index, itemSchema] of node.prefixItems.entries()) walk(itemSchema, `${currentPath}[${index}]`);
    }
    for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[combinator])) {
        for (const [index, branch] of node[combinator].entries()) {
          walk(branch, `${currentPath}.${combinator}[${index}]`);
        }
      }
    }
  };
  walk(schema, rootPath);
  return undescribed;
}
