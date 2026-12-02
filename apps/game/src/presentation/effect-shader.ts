const normalVarying = /\bvs_TEXCOORD7\b/;
const normalLines = [
  'varying highp vec3 vs_TEXCOORD7;',
  'vs_TEXCOORD7.x = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[0].xyz);',
  'vs_TEXCOORD7.y = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[1].xyz);',
  'vs_TEXCOORD7.z = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[2].xyz);',
];
const lightingInputs = [
  {
    symbols: /\b(?:_WorldSpaceCameraPos|vs_TEXCOORD8)\b/,
    lines: [
      'uniform \tvec3 _WorldSpaceCameraPos;',
      'varying highp vec3 vs_TEXCOORD8;',
      'vs_TEXCOORD8.xyz = (-u_xlat0.xyz) + _WorldSpaceCameraPos.xyz;',
    ],
  },
  {
    symbols: /\b(?:_WorldSpaceLightPos0|vs_TEXCOORD6)\b/,
    lines: [
      'uniform \tvec4 _WorldSpaceLightPos0;',
      'varying highp vec3 vs_TEXCOORD6;',
      'vs_TEXCOORD6.xyz = (-u_xlat0.xyz) * _WorldSpaceLightPos0.www + _WorldSpaceLightPos0.xyz;',
    ],
  },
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

function removeUnusedLines(lines: string[], symbols: RegExp, expected: readonly string[]): boolean {
  const matches: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (!symbols.test(line)) continue;
    if (line.trim() !== expected[matches.length]) return false;
    matches.push(index);
  }
  if (matches.length !== expected.length) return false;
  // Keep original line positions for driver diagnostics.
  for (const index of matches) lines[index] = lines[index]!.endsWith('\r') ? '\r' : '';
  return true;
}

export function stripUnusedEffectLightingInputs(vertex: string, fragment: string): string {
  if (!authoredSyntax(vertex, vertexDirectives) || !authoredSyntax(fragment, fragmentDirectives)) return vertex;
  const lines = vertex.split('\n');
  let changed = false;
  for (const { symbols, lines: expected } of lightingInputs) {
    // Some mobile drivers report uniforms for these unused varyings with no bindable location.
    if (!symbols.test(fragment) && removeUnusedLines(lines, symbols, expected)) changed = true;
  }
  return changed ? lines.join('\n') : vertex;
}

/** This effect draw links vertex and fragment stages without transform feedback. */
export function stripUnusedEffectNormal(vertex: string, fragment: string): string {
  if (normalVarying.test(fragment) || !authoredSyntax(vertex, vertexDirectives) || !authoredSyntax(fragment, fragmentDirectives)) return vertex;
  const lines = vertex.split('\n');
  return removeUnusedLines(lines, normalVarying, normalLines) ? lines.join('\n') : vertex;
}
