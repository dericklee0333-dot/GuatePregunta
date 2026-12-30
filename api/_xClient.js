import admin from 'firebase-admin';

const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY || '';
const formattedPrivateKey = rawPrivateKey
  .replace(/^"|"$/g, '')
  .replace(/\\n/g, '\n');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: formattedPrivateKey,
    }),
  });
}

export const db = admin.firestore();
export const auth = admin.auth();

export async function xFetch(endpoint, options = {}) {
  const tokenRef = db.collection('config').doc('x_oauth');
  const tokenSnap = await tokenRef.get();
  if (!tokenSnap.exists) throw new Error('Falta config/x_oauth en Firestore');

  let { accessToken, refreshToken } = tokenSnap.data();

  const makeRequest = (token) =>
    fetch(`https://api.x.com${endpoint}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });

  let response = await makeRequest(accessToken);

  if (response.status === 401) {
    const basicAuth = Buffer.from(
      `${process.env.X_CLIENT_ID}:${process.env.X_CLIENT_SECRET}`
    ).toString('base64');

    const refreshRes = await fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });

    if (!refreshRes.ok) {
      const errText = await refreshRes.text();
      throw new Error(`Error renovando token de X: ${errText}`);
    }

    const newTokens = await refreshRes.json();
    accessToken = newTokens.access_token;
    refreshToken = newTokens.refresh_token;

    await tokenRef.set(
      {
        accessToken,
        refreshToken,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    response = await makeRequest(accessToken);
  }

  return response;
}
