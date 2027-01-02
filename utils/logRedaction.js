// Safe error serialization for logs and diagnostics.
//
// MongoDB errors can carry connection strings, credentials or driver-internal
// details. We preserve the fields operators need (code, codeName, labels,
// stage, cause) while stripping secrets before anything reaches a log sink.
const REDACTED = '[REDACTED]';

const SENSITIVE_PATTERNS = [
  /mongodb(?:\+srv)?:\/\/[^\s'"`]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)\b\s*[:=]\s*[^\s,;'"`]+/gi,
];

const KNOWN_ERROR_LABELS = [
  'TransientTransactionError',
  'UnknownTransactionCommitResult',
  'RetryableWriteError',
  'DuplicateKey',
  'NetworkError',
  'ServerSelectionError',
];

const redactString = (value) => {
  if (value == null) return value;
  let output = String(value);
  for (const pattern of SENSITIVE_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }
  return output;
};

const sanitizeValue = (value, depth = 0, seen = new WeakSet()) => {
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return redactString(value);
  if (depth >= 4) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1, seen));
  }
  if (typeof value.toObject === 'function' && !(value instanceof Error)) {
    try {
      return sanitizeValue(value.toObject(), depth + 1, seen);
    } catch {
      // fall through to plain object traversal
    }
  }
  if (value instanceof Error) {
    return serializeErrorForLog(value, { includeStack: false, depth: depth + 1 });
  }
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'function') continue;
    if (/password|secret|token|credential|connectionstring|authorization/i.test(key)) {
      result[key] = REDACTED;
      continue;
    }
    result[key] = sanitizeValue(item, depth + 1, seen);
  }
  return result;
};

const getErrorLabels = (error) => {
  if (!error || typeof error !== 'object') return [];
  const labels = new Set();
  if (Array.isArray(error.errorLabels)) {
    for (const label of error.errorLabels) labels.add(String(label));
  }
  if (error.errorLabelSet && typeof error.errorLabelSet.forEach === 'function') {
    try {
      error.errorLabelSet.forEach((label) => labels.add(String(label)));
    } catch {
      // ignore malformed label set
    }
  }
  if (typeof error.hasErrorLabel === 'function') {
    for (const label of KNOWN_ERROR_LABELS) {
      try {
        if (error.hasErrorLabel(label)) labels.add(label);
      } catch {
        // ignore predicate failures
      }
    }
  }
  return [...labels];
};

const serializeErrorForLog = (error, { includeStack = true, depth = 0 } = {}) => {
  if (error == null) return null;
  if (typeof error !== 'object') return { message: redactString(error) };
  const output = {
    name: error.name ? redactString(error.name) : undefined,
    message: redactString(error.message || String(error)),
  };
  if (error.code != null) output.code = error.code;
  if (error.codeName != null) output.codeName = redactString(error.codeName);
  if (error.statusCode != null) output.statusCode = error.statusCode;
  if (error.retryExhausted != null) output.retryExhausted = error.retryExhausted;
  const labels = getErrorLabels(error);
  if (labels.length > 0) output.errorLabels = labels;
  if (error.transactionDiagnostics != null) {
    output.transactionDiagnostics = sanitizeValue(error.transactionDiagnostics, depth + 1);
  }
  if (error.settlementContext != null) {
    output.settlementContext = sanitizeValue(error.settlementContext, depth + 1);
  }
  if (error.partialSettlement != null) {
    output.partialSettlement = sanitizeValue(error.partialSettlement, depth + 1);
  }
  if (error.failedSettlements != null) {
    output.failedSettlements = sanitizeValue(error.failedSettlements, depth + 1);
  }
  if (includeStack && error.stack) output.stack = redactString(error.stack);
  if (error.cause && depth < 3) {
    output.cause = serializeErrorForLog(error.cause, { includeStack, depth: depth + 1 });
  }
  return output;
};

module.exports = {
  REDACTED,
  redactString,
  sanitizeValue,
  getErrorLabels,
  serializeErrorForLog,
};
