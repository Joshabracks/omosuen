import projection from './projection.glsl';

/**
 * Every shader chunk, by the name used in `#include "name"`. Pass to
 * `composeShader` when building a program.
 */
export const shaderChunks: Record<string, string> = {
  projection,
};
