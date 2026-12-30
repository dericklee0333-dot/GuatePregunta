import admin from 'firebase-admin';
import { db, xFetch } from './_xClient.js';

export default async function handler(req, res) {
  const authHeader = req.headers.authorization;
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  try {
    const configRef = db.collection('config').doc('x_oauth');
    const configSnap = await configRef.get();
    const configData = configSnap.data() || {};

    let botUserId = configData.botUserId;
    if (!botUserId) {
      const meRes = await xFetch('/2/users/me');
      const meJson = await meRes.json();
      botUserId = meJson.data?.id;
      if (!botUserId) throw new Error('No se pudo obtener el ID de @GuatePregunta');
      await configRef.set({ botUserId }, { merge: true });
    }

    const params = new URLSearchParams({
      'tweet.fields': 'conversation_id,in_reply_to_user_id,author_id,created_at',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: '50',
    });

    if (configData.lastMentionId) {
      params.set('since_id', configData.lastMentionId);
    }

    const mentionsRes = await xFetch(`/2/users/${botUserId}/mentions?${params.toString()}`);
    if (!mentionsRes.ok) {
      const err = await mentionsRes.text();
      return res.status(mentionsRes.status).json({ error: err });
    }

    const mentionsData = await mentionsRes.json();
    const tweets = mentionsData.data || [];
    const users = mentionsData.includes?.users || [];

    if (tweets.length === 0) {
      return res.status(200).json({ message: 'Sin menciones nuevas', processed: 0 });
    }

    // Mapear author_id -> username en minúsculas sin '@'
    const userMap = {};
    for (const u of users) {
      userMap[u.id] = u.username.toLowerCase();
    }

    // Cargar candidatos por twitter_handle en minúsculas sin '@'
    const candidatesSnap = await db.collection('candidates').get();
    const candidatesByHandle = {};
    candidatesSnap.forEach((doc) => {
      const data = doc.data();
      const rawHandle = (data.twitter_handle || data.handle || '').replace(/^@/, '').toLowerCase();
      if (rawHandle) {
        candidatesByHandle[rawHandle] = { id: doc.id, ...data };
      }
    });

    let processedCount = 0;

    for (const tweet of tweets) {
      if (!tweet.conversation_id || tweet.conversation_id === tweet.id) continue;

      const authorHandle = userMap[tweet.author_id];
      if (!authorHandle || !candidatesByHandle[authorHandle]) continue;

      const qSnap = await db
        .collection('questions')
        .where('tweet_id', '==', tweet.conversation_id)
        .where('status', 'in', ['publicada', 'aprobada'])
        .limit(1)
        .get();

      if (qSnap.empty) continue;

      const questionDoc = qSnap.docs[0];
      const questionData = questionDoc.data();
      const targetHandle = String(questionData.candidate_handle || '').replace(/^@/, '').toLowerCase();

      if (targetHandle !== 'all' && targetHandle !== authorHandle) {
        continue;
      }

      const answerUrl = `https://x.com/${authorHandle}/status/${tweet.id}`;
      const candidateRef = db.collection('candidates').doc(candidatesByHandle[authorHandle].id);

      const batch = db.batch();
      batch.update(questionDoc.ref, {
        status: 'respondida',
        answer_text: tweet.text,
        answer_url: answerUrl,
        answer_author: authorHandle,
        answered_at: admin.firestore.Timestamp.fromDate(new Date(tweet.created_at)),
      });

      batch.update(candidateRef, {
        answered_count: admin.firestore.FieldValue.increment(1),
      });

      await batch.commit();
      processedCount++;
    }

    if (mentionsData.meta?.newest_id) {
      await configRef.set({ lastMentionId: mentionsData.meta.newest_id }, { merge: true });
    }

    return res.status(200).json({
      message: 'Revisión completada',
      fetched: tweets.length,
      processed: processedCount,
    });
  } catch (error) {
    console.error('Error en check-replies:', error);
    return res.status(500).json({ error: error.message });
  }
}
