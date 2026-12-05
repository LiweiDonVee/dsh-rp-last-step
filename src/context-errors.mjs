import { PresetError } from './core.mjs';

// Cross-plugin classes are not shared imports. Accept only their published names
// and known public codes; never forward provider messages, causes or stacks.
const codes = {
  ContextError: new Set([
    'INPUT_BUDGET', 'SUMMARY_BUDGET', 'MATERIAL_BUDGET', 'MAX_STEPS',
    'CONTEXT_DISABLED', 'DATABASE_CAPABILITY_UNAVAILABLE', 'DATABASE_UNAVAILABLE',
    'EFFECTIVE_HISTORY_UNAVAILABLE', 'HISTORY_INVALID', 'HISTORY_NOT_FOUND',
    'INVALID_ANCHOR', 'INVALID_DATABASE', 'INVALID_HISTORY', 'INVALID_MATERIAL',
    'INVALID_MODEL_CALL', 'INVALID_MODEL_CONFIG', 'INVALID_PLAN', 'INVALID_REFERENCE',
    'INVALID_REPRESENTATION', 'INVALID_RESPONSE', 'INVALID_SUMMARY', 'MISSING_SUMMARY',
    'MATERIAL_UNAVAILABLE', 'MODEL_CALL_FAILED', 'MODEL_ROUTE_CHANGED', 'MODEL_STREAM_INVALID',
    'MODEL_STREAM_INCOMPLETE', 'MODEL_TOOL_CALL_REJECTED',
    'REVISION_CONFLICT', 'ANCHOR_REQUIRED', 'AGENT_MISMATCH', 'FORBIDDEN',
    'SESSION_NOT_FOUND', 'SESSION_UNAVAILABLE', 'STORE_CORRUPT', 'UNAVAILABLE',
  ]),
  DatabaseError: new Set([
    'AGENT_MISMATCH', 'AGENT_REQUIRED', 'ANCHOR_REQUIRED', 'DISABLED', 'DUPLICATE_ID',
    'ENTRY_DISABLED', 'ENTRY_NOT_FOUND', 'FORBIDDEN', 'HISTORY_INVALID', 'INACTIVE_SOURCE',
    'INVALID_BINDING', 'INVALID_DATA', 'INVALID_FACT_STATE', 'INVALID_OPERATION',
    'INVALID_REFERENCE', 'INVALID_RETRIEVAL_CONFIG', 'INVALID_SEARCH', 'INVALID_SESSION',
    'INVALID_STORY_STATE', 'NOT_BOUND', 'NOT_FOUND', 'OWNER_REQUIRED',
    'QUALIFIED_REFERENCE_REQUIRED', 'READ_ONLY', 'REQUIRED', 'RETRIEVAL_PROVIDER_ERROR',
    'REVISION_CONFLICT', 'SESSION_NOT_FOUND', 'SESSION_UNAVAILABLE', 'UNAVAILABLE',
    'WORLD_BOOK_NOT_FOUND',
  ]),
};

export function contextPreparationError(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'ContextError' && error.code === 'CANCELLED') {
    return new DOMException('RP context preparation was cancelled', 'AbortError');
  }
  if (!Object.hasOwn(codes, error?.name) || !codes[error.name].has(error?.code)) return error;
  const message = `[${error.code}] rp-context.prepare failed before preset assembly and writing.`;
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
  const result = new PresetError(error.code, message, status);
  result.errorStage = 'rp-context.prepare';
  return result;
}
