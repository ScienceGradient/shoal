// Each mark's name and the colour it is drawn in
import { IconMetadata } from "@/types/icon";

const iconMetadata: Record<string, IconMetadata> = {
  claude: {
    name: "claude",
    displayName: "Claude",
    category: "ai-provider",
    keywords: ["anthropic"],
    defaultColor: "#D4915D",
  },
  deepseek: {
    name: "deepseek",
    displayName: "DeepSeek",
    category: "ai-provider",
    keywords: ["deep", "seek"],
    defaultColor: "#1E88E5",
  },
  gemini: {
    name: "gemini",
    displayName: "Gemini",
    category: "ai-provider",
    keywords: ["google"],
    defaultColor: "#4285F4",
  },
  githubcopilot: {
    name: "githubcopilot",
    displayName: "githubcopilot",
    category: "other",
    keywords: [],
    defaultColor: "currentColor",
  },
  grok: {
    name: "grok",
    displayName: "grok",
    category: "other",
    keywords: [],
    defaultColor: "currentColor",
  },
  kimi: {
    name: "kimi",
    displayName: "Kimi",
    category: "ai-provider",
    keywords: ["moonshot"],
    defaultColor: "#1783FF",
  },
  minimax: {
    name: "minimax",
    displayName: "MiniMax",
    category: "ai-provider",
    keywords: ["minimax"],
    defaultColor: "#FF6B6B",
  },
  omp: {
    name: "omp",
    displayName: "Oh My Pi",
    category: "ai-provider",
    shape: "tile",
    keywords: ["omp", "oh my pi", "oh-my-pi", "pi"],
    defaultColor: "#9b4dff",
  },
  openai: {
    name: "openai",
    displayName: "OpenAI",
    category: "ai-provider",
    keywords: ["gpt", "chatgpt"],
    defaultColor: "currentColor",
  },
  openclaw: {
    name: "openclaw",
    displayName: "OpenClaw",
    category: "ai-provider",
    keywords: ["openclaw", "lobster", "claw"],
    defaultColor: "#ff4f40",
  },
  antigravity: {
    name: "antigravity",
    displayName: "Antigravity",
    category: "ai-provider",
    keywords: ["antigravity", "agy", "google"],
    defaultColor: "#3186FF",
  },
  hermes: {
    name: "hermes",
    displayName: "Hermes",
    category: "ai-provider",
    keywords: ["hermes", "agent", "nous", "nousresearch"],
    defaultColor: "#000000",
  },
  qwen: {
    name: "qwen",
    displayName: "qwen",
    category: "other",
    keywords: [],
    defaultColor: "currentColor",
  },
};

export function getIconMetadata(name: string): IconMetadata | undefined {
  return iconMetadata[name.toLowerCase()];
}
