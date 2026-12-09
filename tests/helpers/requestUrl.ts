/** The URL of a `fetch` input, without stringifying a `Request` as "[object Request]". */
export function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}
