// ============================================================
//  DeepSeek API 配置
//  在这里填入你的 API Key，保存后重新加载扩展即可生效。
//  申请地址：https://platform.deepseek.com/api_keys
//
//  也可以在扩展面板右上角的「设置」里填写，优先级高于本文件。
// ============================================================

globalThis.DEEPSEEK_CONFIG = {
  apiKey: '',                              // 密钥仅在本机填写，不要写进本文件
  baseUrl: 'https://api.deepseek.com',     // 一般不用改
  model: 'deepseek-chat',                  // 可选 deepseek-reasoner
  temperature: 0.3                         // 越低越稳定，0.2~0.5 适合术语解释
};
