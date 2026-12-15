// Тема 7: той самий useChat-компонент, але інструменти приходять з MCP-сервера (/api/mcp).
import ChatAiSdk from "../ai-sdk/chat-ai-sdk";

export default function McpPage() {
  return (
    <main className="flex-1 bg-zinc-50 dark:bg-black">
      <ChatAiSdk
        api="/api/chat/mcp"
        title="Gemini Chat · MCP"
        subtitle="Тема 7 · інструменти з MCP-сервера по HTTP"
        emptyHint="Ті самі інструменти, що й у /tools, але отримані через MCP (tools/list → tools/call). Спробуйте:"
        examples={[
          "Яка зараз погода в Одесі і скільки це у Фаренгейтах?",
          "Котра година в Нью-Йорку?",
          "Порахуй 1/0 калькулятором",
        ]}
      />
    </main>
  );
}
