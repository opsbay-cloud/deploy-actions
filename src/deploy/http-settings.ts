import { record } from '../core/api.ts';
import { ConfigError } from '../core/config.ts';

const sizes = new Set(['max_request_body_size', 'proxy_buffer_size', 'busy_buffer_size']);
const switches = new Set(['buffer_requests', 'buffer_responses', 'server_tokens']);

function invalid(field: string, expected: string): never {
  throw new ConfigError(`Invalid http.${field}. ${expected}`);
}

function validateSize(value: unknown, field: string, allowZero = false): void {
  if (typeof value !== 'string' || !/^[0-9]{1,10}[kKmM]?$/.test(value) || (!allowZero && parseInt(value, 10) === 0)) {
    invalid(field, 'Use a size string such as "16k" or "8m".');
  }
}

export function validateHttpSettings(settings: unknown): void {
  if (!record(settings) || Object.keys(settings).length === 0) throw new ConfigError('http must contain at least one HTTP setting.');
  for (const [key, value] of Object.entries(settings)) {
    if (sizes.has(key)) {
      validateSize(value, key, key === 'max_request_body_size');
    } else if (switches.has(key)) {
      if (typeof value !== 'boolean') invalid(key, 'Use true or false.');
    } else if (key === 'proxy_buffers') {
      if (!record(value) || Object.keys(value).length !== 2 || typeof value.count !== 'number' ||
        !Number.isInteger(value.count) || value.count < 2 || value.count > 65535) invalid(key, 'Set count (2–65535) and size.');
      validateSize(value.size, 'proxy_buffers.size');
    } else if (key === 'response_headers') {
      if (!record(value) || !Object.keys(value).length) invalid(key, 'Supply a mapping of header names to literal strings.');
      for (const [name, literal] of Object.entries(value)) {
        if (!/^[A-Za-z0-9-]+$/.test(name) || typeof literal !== 'string' ||
          !/^[\x20-\x7e]+$/.test(literal) || /["$\\]/.test(literal)) invalid(key, 'Use a header name and a printable literal without double quotes, variables or escapes.');
      }
    } else invalid(key, 'See the HTTP settings table for supported keys.');
  }
}
