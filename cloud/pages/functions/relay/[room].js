export function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  url.pathname = url.pathname.slice('/relay'.length);
  return env.LAN_RELAY.fetch(new Request(url, request));
}
