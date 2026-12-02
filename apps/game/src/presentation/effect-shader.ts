const normalVarying = /\bvs_TEXCOORD7\b/;
const normalLines = [
  'varying highp vec3 vs_TEXCOORD7;',
  'vs_TEXCOORD7.x = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[0].xyz);',
  'vs_TEXCOORD7.y = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[1].xyz);',
  'vs_TEXCOORD7.z = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[2].xyz);',
];
const normalInputs = [
  { symbols: /\bhlslcc_mtx4x4unity_WorldToObject\b/,
    declaration: /^uniform[ \t]+vec4[ \t]+hlslcc_mtx4x4unity_WorldToObject\[4\];$/ },
  { symbols: /\bin_NORMAL0\b/,
    declaration: /^attribute[ \t]+highp[ \t]+vec3[ \t]+in_NORMAL0;$/ },
];
const texcoord2Varying = /\bvs_TEXCOORD2\b/;
const texcoord2Input = /\bin_TEXCOORD2\b/;
const texcoord2Lines = [
  'varying highp vec4 vs_TEXCOORD2;',
  'vs_TEXCOORD2.xzw = vec3(0.0, 0.0, 0.0);',
  'vs_TEXCOORD2.y = in_TEXCOORD2.y;',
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

function removeUnusedLines(lines: string[], symbols: RegExp, expected: readonly (string | RegExp)[]): boolean {
  const matches: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (!symbols.test(line)) continue;
    const pattern = expected[matches.length];
    const text = line.trim();
    if (typeof pattern === 'string' ? pattern !== text : !pattern?.test(text)) return false;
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
  if (!removeUnusedLines(lines, normalVarying, normalLines)) return vertex;
  for (const { symbols, declaration } of normalInputs) {
    // Remove the declaration only when the deleted writes were its only use.
    if (!symbols.test(fragment)) removeUnusedLines(lines, symbols, [declaration]);
  }
  return lines.join('\n');
}

export function stripUnusedEffectVertexInputs(vertex: string, fragment: string): string {
  const lighting = stripUnusedEffectLightingInputs(vertex, fragment);
  const source = stripUnusedEffectNormal(lighting, fragment);
  if (!texcoord2Input.test(source) || texcoord2Varying.test(fragment) ||
      !authoredSyntax(source, vertexDirectives) || !authoredSyntax(fragment, fragmentDirectives)) return source;
  const lines = source.split('\n');
  if (!removeUnusedLines(lines, texcoord2Varying, texcoord2Lines)) return source;
  if (!texcoord2Input.test(fragment)) removeUnusedLines(lines, texcoord2Input, ['attribute highp vec4 in_TEXCOORD2;']);
  return lines.join('\n');
}
