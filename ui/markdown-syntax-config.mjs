// Adapted from BVnote-v4, main 0602147, syntax configuration.
export const syntax = Object.freeze({
  contrast: 4.5,
  saturation: 0.72,
  lightness: 0.55,
  adjustSteps: 24,
  maxTokensPerLine: 512,
  maxParseChars: 8192,
  maxMarkdownCodeChars: 65536,
  maxMarkdownCodeLines: 2048,
  cacheTokenOverheadBytes: 64,
  cacheLineOverheadBytes: 32,
  colorAdjustmentRatio: 0.25,
  embeddedTags: Object.freeze({
    script: 'javascript',
    style: 'css'
  }),
  aliases: Object.freeze({
    'c++': 'cpp',
    'c#': 'java',
    csharp: 'java',
    cs: 'java',
    kotlin: 'java',
    kt: 'java',
    bash: 'shell',
    zsh: 'shell',
    powershell: 'shell',
    pwsh: 'shell',
    html: 'markup',
    xml: 'markup',
    svg: 'markup',
    yml: 'config',
    yaml: 'config',
    toml: 'config',
    ini: 'config',
    text: 'plain',
    txt: 'plain',
    plaintext: 'plain',
    none: 'plain'
  }),
  roles: Object.freeze({
    keyword: 0,
    type: 42,
    function: 78,
    string: 145,
    number: 190,
    comment: 215,
    operator: 250,
    property: 285,
    meta: 320
  }),
  languages: Object.freeze({
    cpp: 'c cpp cc cxx h hpp',
    python: 'py pyw',
    javascript: 'js mjs cjs jsx',
    typescript: 'ts tsx',
    java: 'java kt cs',
    rust: 'rs',
    go: 'go',
    shell: 'sh ps1 bat',
    markup: 'html htm xml',
    css: 'css',
    json: 'json',
    config: 'yaml yml toml ini conf gitignore',
    sql: 'sql',
    assembly: 'asm s cos'
  })
});

