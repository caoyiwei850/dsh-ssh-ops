import { AsyncLocalStorage } from "node:async_hooks";
import { defineTool } from "@deepseek-ai/dsh-tools";

const conversation = new AsyncLocalStorage();

export function toolConversationId(execution) {
  const id = execution?.agent?.session?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export function currentToolConversationId() {
  return conversation.getStore()?.id;
}

export function inToolCall() { return conversation.getStore() !== undefined; }

export function defineConversationTool(options) {
  return defineTool({
    ...options,
    execute(args, execution) {
      return conversation.run({ id: toolConversationId(execution) }, () => options.execute(args, execution));
    }
  });
}
