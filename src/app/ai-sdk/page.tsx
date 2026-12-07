import ChatAiSdk from "./chat-ai-sdk";

export default function AiSdkPage() {
  return (
    <main className="flex-1 bg-zinc-50 dark:bg-black">
      <ChatAiSdk
        api="/api/chat/ai-sdk"
        title="Gemini Chat · AI SDK"
        subtitle="Тема 3 · streamText + useChat"
      />
    </main>
  );
}
