// Тема 4: той самий useChat-компонент, але роут з інструментами.
import ChatAiSdk from "../ai-sdk/chat-ai-sdk";

export default function ToolsPage() {
  return (
    <main className="flex-1 bg-zinc-50 dark:bg-black">
      <ChatAiSdk
        api="/api/chat/tools"
        title="Gemini Chat · Tools"
        subtitle="Тема 4 · tool calling + stopWhen"
        emptyHint="Чат з інструментами: поточний час, погода, точні обчислення. Спробуйте:"
        examples={[
          "Яка зараз погода у Львові і скільки це у Фаренгейтах?",
          "Котра година в Токіо?",
          "Поясни різницю між let і const з прикладом коду",
        ]}
      />
    </main>
  );
}
