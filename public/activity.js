// Runs only when Discord launches the game as an Activity (the URL carries frame_id).
// The SDK is vendored at /vendor/ because the page's CSP allows scripts from this origin only.
// Discord answers the handshake within moments. A launch URL opened outside Discord never gets an answer, and the game
// must still start there, so stop waiting and let the caller carry on without a Discord sign-in.
export const discordReady = (sdk, timeoutMs = 10000) => Promise.race([sdk.ready(), new Promise((_resolve, reject) => {
  setTimeout(() => reject(new Error('Discord did not respond.')), timeoutMs);
})]);
export async function signInWithDiscord(api) {
  const {DiscordSDK} = await import('/vendor/discord-embedded-app-sdk.js');
  const {clientId} = await api('/api/activity/config');
  const sdk = new DiscordSDK(clientId);
  await discordReady(sdk);
  const {code} = await sdk.commands.authorize({client_id: clientId, response_type: 'code', state: '', prompt: 'none', scope: ['identify']});
  const session = await api('/api/activity/session', {method: 'POST', body: {code}});
  await sdk.commands.authenticate({access_token: session.accessToken});
  return {token: session.token, csrf: session.csrf, user: session.user};
}
