import admin from 'firebase-admin';
import { db, auth, xFetch } from './_xClient.js';

const ADMIN_UID = 'bWtwzD418gSiBO9fm8vy5fo6rEF2';
const X_WEB_BASE = 'https://x.com';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Método no permitido' });
  }

  try {
    // 1. Verificar identidad del administrador
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) {
      return res.status(401).json({ success: false, error: 'Token de autenticación requerido' });
    }

    const decoded = await auth.verifyIdToken(idToken);
    if (decoded.uid !== ADMIN_UID) {
      return res.status(403).json({ success: false, error: 'No autorizado' });
    }

    // 2. Obtener pregunta
    const { questionId } = req.body || {};
    if (!questionId) {
      return res.status(400).json({ success: false, error: 'Falta questionId' });
    }

    const qRef = db.collection('questions').doc(questionId);
    const qSnap = await qRef.get();
    if (!qSnap.exists) {
      return res.status(404).json({ success: false, error: 'Pregunta no encontrada' });
    }

    const question = qSnap.data();
    if (question.status === 'publicada' || question.status === 'aprobada') {
      return res.status(400).json({ success: false, error: 'Esta pregunta ya fue publicada' });
    }

    // 3. Resolver @handles
    let mentions = '';
    if (question.candidate_handle === 'all') {
      const candSnap = await db.collection('candidates').get();
      const handles = candSnap.docs
        .map((d) => d.data().twitter_handle || d.data().candidate_handle || '')
        .filter(Boolean)
        .map((h) => `@${h.replace(/^@/, '')}`);
      mentions = handles.join(' ');
    } else {
      const cleanHandle = String(question.candidate_handle || '').replace(/^@/, '');
      mentions = cleanHandle ? `@${cleanHandle}` : '';
    }

    // 4. Construir texto del tuit SIN URLs (<= 280 caracteres)
    const header = `🇬🇹 Pregunta ciudadana (${question.category}):\n\n`;
    const footer = mentions ? `\n\n${mentions}` : '';
    const maxQuestionLen = 280 - header.length - footer.length;

    let cleanContent = String(question.content || '').trim();
    if (cleanContent.length > maxQuestionLen) {
      cleanContent = cleanContent.slice(0, maxQuestionLen - 1) + '…';
    }

    const tweetText = `${header}${cleanContent}${footer}`;

    // 5. Publicar en X API v2
    const xRes = await xFetch('/2/tweets', {
      method: 'POST',
      body: JSON.stringify({ text: tweetText }),
    });

    const xData = await xRes.json();
    if (!xRes.ok) {
      return res.status(xRes.status).json({
        success: false,
        error: xData.detail || xData.title || 'Error en X API',
      });
    }

    const tweetId = xData.data.id;
    const tweetUrl = `${X_WEB_BASE}/GuatePregunta/status/${tweetId}`;

    // 6. Actualizar Firestore
    await qRef.update({
      status: 'publicada',
      tweet_id: tweetId,
      tweet_url: tweetUrl,
      published_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.status(200).json({ success: true, tweetId, tweetUrl });
  } catch (error) {
    console.error('Error en publish-x:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}

