/**
 * Resolves `#include "name"` lines in GLSL source against a table of chunks.
 *
 * GLSL ES has no include directive and the engine's shaders are raw strings,
 * so anything two shaders must agree on (the projection and depth maths
 * above all) would otherwise be copied by hand into each. A chunk is pasted in
 * place of its include line, once, at program build time.
 *
 * Deliberately minimal: one include per line, no nesting, no include guards.
 * An unknown chunk name throws -- a shader that silently compiled without its
 * chunk would fail later with an error that names the wrong thing.
 *
 * Leaf module (no imports), so it runs under bare `tsx`.
 */

const INCLUDE_LINE = /^[ \t]*#include[ \t]+"([^"]+)"[ \t]*$/gm;

export function composeShader(
  source: string,
  chunks: Record<string, string>,
): string {
  return source.replace(INCLUDE_LINE, (_line: string, name: string) => {
    const chunk = chunks[name];
    if (typeof chunk !== 'string') {
      throw new Error(
        `composeShader: unknown shader chunk "${name}" (known: ` +
          `${Object.keys(chunks).join(', ') || 'none'})`,
      );
    }
    return chunk;
  });
}
