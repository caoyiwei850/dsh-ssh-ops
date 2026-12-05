import { AsyncLocalStorage } from "node:async_hooks";
import { defineTool } from "@deepseek-ai/dsh-tools";

const conversation = new AsyncLocalStorage();

export function toolConversationId(execution) {
  const id = execution?.agent?.session?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export function currentToolConversationId() {
  return conversation.getStore();
}

export function defineConversationTool(options) {
  return defineTool({
    ...options,
    execute(args, execution) {
      return conversation.run(toolConversationId(execution), () => options.execute(args, execution));
    }
  });
}
