declare module '*.frag' {
  const postProcessFragmentShader: string;
  export default postProcessFragmentShader;
}
declare module '*.glsl' {
  const shaderChunk: string;
  export default shaderChunk;
}
declare module '*.vert' {
  const postProcessVertexShader: string;
  export default postProcessVertexShader;
}
