const normalVarying = /\bvs_TEXCOORD7\b/;
const normalLines = [
  'varying highp vec3 vs_TEXCOORD7;',
  'vs_TEXCOORD7.x = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[0].xyz);',
  'vs_TEXCOORD7.y = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[1].xyz);',
  'vs_TEXCOORD7.z = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[2].xyz);',
];
const vertexDirectives = new Set(['#version 100']);
const fragmentDirectives = new Set([
  '#version 100', '#ifdef GL_FRAGMENT_PRECISION_HIGH', '#else', '#endif', '#define SV_Target0 gl_FragData[0]',
]);

function authoredSyntax(source: string, directives: ReadonlySet<string>): boolean {
  if (source.includes('\\') || source.includes('/*')) return false;
  return source.split('\n').every(line => {
    const text = line.trim();
    return !text.startsWith('#') || directives.has(text);
  });
}

/** This effect draw links vertex and fragment stages without transform feedback. */
export function stripUnusedEffectNormal(vertex: string, fragment: string): string {
  if (normalVarying.test(fragment) || !authoredSyntax(vertex, vertexDirectives) || !authoredSyntax(fragment, fragmentDirectives)) return vertex;
  const lines = vertex.split('\n');
  let removed = 0;
  for (const [index, line] of lines.entries()) {
    const text = line.trim();
    if (!normalVarying.test(text)) continue;
    if (text !== normalLines[removed]) return vertex;
    // Keep original line positions for driver diagnostics.
    lines[index] = line.endsWith('\r') ? '\r' : '';
    removed++;
  }
  return removed === normalLines.length ? lines.join('\n') : vertex;
}
