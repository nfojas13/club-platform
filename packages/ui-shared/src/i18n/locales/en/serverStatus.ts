// What `GET /api/v1/status` says. For a server that cannot be reached (a network error or any other
// answer), use `errors:network`.
export const serverStatus = {
  checking: 'Checking the server…',
  working: 'The server is working.',
  notReady: 'The server is not ready. Try again shortly.',
};
