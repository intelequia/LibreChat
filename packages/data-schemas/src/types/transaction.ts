export interface TransactionData {
  user: string;
  conversationId: string;
  // Intelequia - BEGIN
  agentId?: string;
  usageSource?: 'web' | 'api';
  // Intelequia - END
  tokenType: string;
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  write1hTokens?: number;
  write12hTokens?: number;
  readTokens?: number;
  messageId?: string;
  inputTokenCount?: number;
  rateDetail?: Record<string, number>;
}
