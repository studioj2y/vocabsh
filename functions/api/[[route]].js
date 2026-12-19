// Cloudflare Pages Functions API for 沪考词汇 v2 (Mobile-First Dual-Track + Vocab Book Autoplay + Multi-User Ready)

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 统一用户身份解析入口（多用户前置预留）：
 * - 单人模式默认返回 'default'，完全无感知；
 * - 开启 Cloudflare Access 时自动按登录邮箱隔离各自进度；
 * - 后期如需自建登录/分人口令，只需扩展此函数即可。
 */
function resolveUserId(request, env) {
  const cfEmail = (request.headers.get("Cf-Access-Authenticated-User-Email") || "").trim().toLowerCase();
  if (cfEmail) return cfEmail;
  return "default";
}

async function ensureUser(db, userId) {
  await db
    .prepare("INSERT OR IGNORE INTO users (id, display_name) VALUES (?, ?)")
    .bind(userId, userId === "default" ? "默认用户" : userId)
    .run();
  await db
    .prepare("INSERT OR IGNORE INTO app_state (user_id, last_new_seq_quick, last_new_seq_deep, default_batch_size, preferred_accent) VALUES (?, 0, 0, 40, 'uk')")
    .bind(userId)
    .run();
}

function hydrateWord(row) {
  return {
    id: row.id,
    seq_id: row.seq_id,
    unit: row.unit,
    initial_letter: row.initial_letter,
    word: row.word,
    phonetic: row.phonetic || "",
    raw_translation: row.raw_translation || "",
    meanings: safeJsonParse(row.meanings_json, []),
    definition_en: row.definition_en || "",
    exchange: safeJsonParse(row.exchange_json, {}),
    examples: safeJsonParse(row.examples_json, []),
    notes: safeJsonParse(row.notes_json, []),
    collins: row.collins || 0,
    oxford: row.oxford || 0,
    pdf_page: row.pdf_page || 0,
    progress: {
      is_starred: Boolean(row.is_starred), // 生词本标记
      in_wrong_book: Boolean(row.in_wrong_book),
      wrong_from_quick: Boolean(row.wrong_from_quick),
      wrong_from_deep: Boolean(row.wrong_from_deep),
      quick_status: row.quick_status || "new",
      quick_correct: row.quick_correct || 0,
      quick_wrong: row.quick_wrong || 0,
      quick_streak: row.quick_streak || 0,
      quick_next_review_at: row.quick_next_review_at || null,
      deep_status: row.deep_status || "new",
      deep_correct: row.deep_correct || 0,
      deep_wrong: row.deep_wrong || 0,
      deep_streak: row.deep_streak || 0,
      deep_next_review_at: row.deep_next_review_at || null,
      total_wrong: (row.quick_wrong || 0) + (row.deep_wrong || 0),
    },
  };
}

const WORD_SELECT = `
  SELECT w.*,
    COALESCE(p.is_starred, 0) AS is_starred,
    COALESCE(p.in_wrong_book, 0) AS in_wrong_book,
    COALESCE(p.wrong_from_quick, 0) AS wrong_from_quick,
    COALESCE(p.wrong_from_deep, 0) AS wrong_from_deep,
    COALESCE(p.quick_status, 'new') AS quick_status,
    COALESCE(p.quick_correct, 0) AS quick_correct,
    COALESCE(p.quick_wrong, 0) AS quick_wrong,
    COALESCE(p.quick_streak, 0) AS quick_streak,
    p.quick_next_review_at,
    COALESCE(p.deep_status, 'new') AS deep_status,
    COALESCE(p.deep_correct, 0) AS deep_correct,
    COALESCE(p.deep_wrong, 0) AS deep_wrong,
    COALESCE(p.deep_streak, 0) AS deep_streak,
    p.deep_next_review_at
  FROM words w
  LEFT JOIN word_progress p ON p.word_id = w.id AND p.user_id = ?
`;

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, "") || "/";
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  const requiredPin = (env.ACCESS_PIN || "").trim();
  if (requiredPin && path !== "/auth/check") {
    const provided = (request.headers.get("X-Access-Pin") || "").trim();
    if (provided !== requiredPin) {
      return json({ error: "需要访问口令", auth_required: true }, 401);
    }
  }

  const db = env.DB;
  if (!db) {
    return json({ error: "未绑定 Cloudflare D1 数据库 (DB)" }, 500);
  }

  const userId = resolveUserId(request, env);

  try {
    if (path === "/auth/check" && method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!requiredPin) return json({ ok: true, auth_required: false });
      const ok = (body.pin || "").trim() === requiredPin;
      return json({ ok, auth_required: true }, ok ? 200 : 401);
    }

    await ensureUser(db, userId);

    // 1. Bootstrap home state & stats
    if (path === "/bootstrap" && method === "GET") {
      const nowIso = new Date().toISOString();
      const state =
        (await db.prepare("SELECT * FROM app_state WHERE user_id = ?").bind(userId).first()) || {
          last_new_seq_quick: 0,
          last_new_seq_deep: 0,
          default_batch_size: 40,
          preferred_accent: "uk",
        };

      const stats = await db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM words) AS total_words,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND in_wrong_book = 1) AS wrong_count,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND is_starred = 1) AS vocab_book_count,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND quick_status = 'mastered') AS quick_mastered,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND quick_status != 'new') AS quick_learned,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND quick_status != 'new' AND (quick_next_review_at IS NULL OR quick_next_review_at <= ?)) AS quick_due,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND deep_status = 'mastered') AS deep_mastered,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND deep_status != 'new') AS deep_learned,
            (SELECT COUNT(*) FROM word_progress WHERE user_id = ? AND deep_status != 'new' AND (deep_next_review_at IS NULL OR deep_next_review_at <= ?)) AS deep_due`
        )
        .bind(userId, userId, userId, userId, userId, nowIso, userId, userId, userId, nowIso)
        .first();

      const lastQuickWord =
        state.last_new_seq_quick > 0
          ? await db.prepare("SELECT seq_id, word FROM words WHERE seq_id = ?").bind(state.last_new_seq_quick).first()
          : null;
      const lastDeepWord =
        state.last_new_seq_deep > 0
          ? await db.prepare("SELECT seq_id, word FROM words WHERE seq_id = ?").bind(state.last_new_seq_deep).first()
          : null;

      return json({
        user_id: userId,
        auth_required: Boolean(requiredPin),
        audio_base_url: (env.AUDIO_BASE_URL || "").replace(/\/+$/, ""),
        state: {
          last_new_seq_quick: state.last_new_seq_quick || 0,
          last_new_seq_deep: state.last_new_seq_deep || 0,
          last_quick_word: lastQuickWord ? lastQuickWord.word : "",
          last_deep_word: lastDeepWord ? lastDeepWord.word : "",
          default_batch_size: state.default_batch_size || 40,
          preferred_accent: state.preferred_accent || "uk",
        },
        stats: stats || {},
      });
    }

    // 2. Save preferences / breakpoint
    if (path === "/state" && method === "POST") {
      const body = await request.json();
      const nowIso = new Date().toISOString();
      const updates = [];
      const binds = [];
      if (Number.isInteger(body.default_batch_size) && body.default_batch_size >= 10 && body.default_batch_size <= 200) {
        updates.push("default_batch_size = ?");
        binds.push(body.default_batch_size);
      }
      if (body.preferred_accent === "uk" || body.preferred_accent === "us") {
        updates.push("preferred_accent = ?");
        binds.push(body.preferred_accent);
      }
      if (Number.isInteger(body.last_new_seq_quick) && body.last_new_seq_quick >= 0) {
        updates.push("last_new_seq_quick = ?");
        binds.push(body.last_new_seq_quick);
      }
      if (Number.isInteger(body.last_new_seq_deep) && body.last_new_seq_deep >= 0) {
        updates.push("last_new_seq_deep = ?");
        binds.push(body.last_new_seq_deep);
      }
      if (updates.length) {
        updates.push("updated_at = ?");
        binds.push(nowIso, userId);
        await db.prepare(`UPDATE app_state SET ${updates.join(", ")} WHERE user_id = ?`).bind(...binds).run();
      }
      return json({ ok: true });
    }

    // 3. Prepare study/quiz batch
    if (path === "/session/prepare" && method === "POST") {
      const body = await request.json();
      const track = body.track === "deep" ? "deep" : "quick";
      const taskType = body.task_type === "review" ? "review" : "new";
      const reviewSource = body.review_source || "due"; // due | wrong | vocab_book | range
      const batchSize = Math.min(200, Math.max(10, Number(body.batch_size) || 40));
      const nowIso = new Date().toISOString();

      await db
        .prepare("UPDATE app_state SET default_batch_size = ?, updated_at = ? WHERE user_id = ?")
        .bind(batchSize, nowIso, userId)
        .run();

      let rows = [];
      let scopeLabel = "";

      if (taskType === "new") {
        const state = await db.prepare("SELECT * FROM app_state WHERE user_id = ?").bind(userId).first();
        const col = track === "deep" ? "last_new_seq_deep" : "last_new_seq_quick";
        const defaultStart = (state?.[col] || 0) + 1;
        const startSeq = Math.max(1, Number(body.start_seq) || defaultStart);
        const res = await db
          .prepare(`${WORD_SELECT} WHERE w.seq_id >= ? ORDER BY w.seq_id ASC LIMIT ?`)
          .bind(userId, startSeq, batchSize)
          .all();
        rows = res.results || [];
        scopeLabel = rows.length
          ? `新背 #${rows[0].seq_id}–#${rows[rows.length - 1].seq_id}`
          : `新背 #${startSeq} 起`;
      } else if (reviewSource === "wrong") {
        const res = await db
          .prepare(
            `${WORD_SELECT} WHERE p.in_wrong_book = 1
             ORDER BY COALESCE(p.quick_last_reviewed_at, p.deep_last_reviewed_at, '') ASC, w.seq_id ASC
             LIMIT ?`
          )
          .bind(userId, batchSize)
          .all();
        rows = res.results || [];
        scopeLabel = `错题本复习 (${rows.length}词)`;
      } else if (reviewSource === "vocab_book" || reviewSource === "starred") {
        const rawLetter = String(body.start_letter || "").trim().toUpperCase();
        const startLetter = /^[A-Z]$/.test(rawLetter) ? rawLetter : "";
        if (startLetter && startLetter !== "A") {
          const res = await db
            .prepare(`${WORD_SELECT} WHERE p.is_starred = 1 AND UPPER(w.initial_letter) >= ? ORDER BY w.seq_id ASC LIMIT ?`)
            .bind(userId, startLetter, batchSize)
            .all();
          rows = res.results || [];
          scopeLabel = `生词本 ${startLetter}起 (${rows.length}词)`;
        } else {
          const res = await db
            .prepare(`${WORD_SELECT} WHERE p.is_starred = 1 ORDER BY w.seq_id ASC LIMIT ?`)
            .bind(userId, batchSize)
            .all();
          rows = res.results || [];
          scopeLabel = `生词本复习 (${rows.length}词)`;
        }
      } else if (reviewSource === "range") {
        const startSeq = Math.max(1, Number(body.start_seq) || 1);
        const endSeq = Math.max(startSeq, Number(body.end_seq) || startSeq + batchSize - 1);
        const res = await db
          .prepare(`${WORD_SELECT} WHERE w.seq_id BETWEEN ? AND ? ORDER BY w.seq_id ASC LIMIT ?`)
          .bind(userId, startSeq, endSeq, batchSize)
          .all();
        rows = res.results || [];
        scopeLabel = `区间复习 #${startSeq}–#${endSeq}`;
      } else {
        const statusCol = track === "deep" ? "p.deep_status" : "p.quick_status";
        const dueCol = track === "deep" ? "p.deep_next_review_at" : "p.quick_next_review_at";
        const res = await db
          .prepare(
            `${WORD_SELECT}
             WHERE ${statusCol} != 'new' AND (${dueCol} IS NULL OR ${dueCol} <= ?)
             ORDER BY COALESCE(${dueCol}, '1970-01-01') ASC, w.seq_id ASC
             LIMIT ?`
          )
          .bind(userId, nowIso, batchSize)
          .all();
        rows = res.results || [];
        if (!rows.length) {
          const fallback = await db
            .prepare(
              `${WORD_SELECT}
               WHERE ${statusCol} != 'new'
               ORDER BY COALESCE(${dueCol}, '9999-12-31') ASC, w.seq_id ASC
               LIMIT ?`
            )
            .bind(userId, batchSize)
            .all();
          rows = fallback.results || [];
          scopeLabel = `已背巩固复习 (${rows.length}词)`;
        } else {
          scopeLabel = `今日到期复习 (${rows.length}词)`;
        }
      }

      return json({
        track,
        task_type: taskType,
        scope_label: scopeLabel,
        words: rows.map(hydrateWord),
      });
    }

    // 4. Create quiz session record
    if (path === "/session/create" && method === "POST") {
      const body = await request.json();
      const track = body.track === "deep" ? "deep" : "quick";
      const taskType = body.task_type === "review" ? "review" : "new";
      const quizMode = ["meaning", "spell", "mixed"].includes(body.quiz_mode) ? body.quiz_mode : "meaning";
      const scopeLabel = String(body.scope_label || "自定义考察").slice(0, 80);
      const totalCount = Math.max(0, Number(body.total_count) || 0);
      const nowIso = new Date().toISOString();

      const res = await db
        .prepare(
          `INSERT INTO quiz_sessions (user_id, track, task_type, quiz_mode, scope_label, total_count, correct_count, started_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
        )
        .bind(userId, track, taskType, quizMode, scopeLabel, totalCount, nowIso)
        .run();

      return json({ session_id: res.meta.last_row_id });
    }

    // 5. Submit single answer
    if (path === "/session/answer" && method === "POST") {
      const body = await request.json();
      const sessionId = Number(body.session_id);
      const wordId = Number(body.word_id);
      const seqId = Number(body.seq_id) || 0;
      const track = body.track === "deep" ? "deep" : "quick";
      const taskType = body.task_type === "review" ? "review" : "new";
      const quizType = body.quiz_type === "spell" ? "spell" : "meaning";
      const isCorrect = body.is_correct ? 1 : 0;
      const isRetry = body.is_retry ? 1 : 0;
      const addToVocabBook = Boolean(body.add_to_vocab_book);
      const quality = Number.isInteger(body.quality) ? body.quality : isCorrect ? 5 : 0;
      const userAnswer = String(body.user_answer || "").slice(0, 120);
      const usedAudio = body.used_audio_hint ? 1 : 0;
      const now = new Date();
      const nowIso = now.toISOString();

      if (!wordId) return json({ error: "缺少 word_id" }, 400);

      await db
        .prepare("INSERT OR IGNORE INTO word_progress (user_id, word_id) VALUES (?, ?)")
        .bind(userId, wordId)
        .run();

      if (addToVocabBook) {
        await db
          .prepare("UPDATE word_progress SET is_starred = 1 WHERE user_id = ? AND word_id = ?")
          .bind(userId, wordId)
          .run();
      }

      if (sessionId) {
        await db
          .prepare(
            `INSERT INTO quiz_records (user_id, session_id, word_id, track, quiz_type, user_answer, is_correct, is_retry, used_audio_hint, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(userId, sessionId, wordId, track, quizType, userAnswer, isCorrect, isRetry, usedAudio, nowIso)
          .run();
      }

      if (!isRetry) {
        const cur = await db
          .prepare("SELECT * FROM word_progress WHERE user_id = ? AND word_id = ?")
          .bind(userId, wordId)
          .first();
        const isDeep = track === "deep";
        let correct = isDeep ? cur.deep_correct : cur.quick_correct;
        let wrong = isDeep ? cur.deep_wrong : cur.quick_wrong;
        let streak = isDeep ? cur.deep_streak : cur.quick_streak;
        let ease = isDeep ? cur.deep_ease : cur.quick_ease;
        let interval = isDeep ? cur.deep_interval : cur.quick_interval;
        let status = isDeep ? cur.deep_status : cur.quick_status;
        let inWrong = cur.in_wrong_book;
        let wrongFromQuick = cur.wrong_from_quick;
        let wrongFromDeep = cur.wrong_from_deep;

        if (quality >= 5) {
          correct += 1;
          streak += 1;
          ease = Math.max(1.3, Number((ease + 0.1).toFixed(2)));
          if (streak === 1) interval = 1;
          else if (streak === 2) interval = 3;
          else interval = Math.min(90, Math.round(Math.max(3, interval) * ease));
          status = streak >= 3 ? "mastered" : "learning";
          if (streak >= 2) {
            inWrong = 0;
            if (isDeep) wrongFromDeep = 0;
            else wrongFromQuick = 0;
          }
        } else {
          wrong += 1;
          streak = 0;
          ease = Math.max(1.3, Number((ease - (quality === 3 ? 0.15 : 0.2)).toFixed(2)));
          interval = 1;
          status = "learning";
          inWrong = 1;
          if (isDeep) wrongFromDeep = 1;
          else wrongFromQuick = 1;
        }

        const nextReview = new Date(now.getTime() + interval * 86400000).toISOString();

        if (isDeep) {
          await db
            .prepare(
              `UPDATE word_progress
               SET in_wrong_book = ?, wrong_from_quick = ?, wrong_from_deep = ?,
                   deep_status = ?, deep_correct = ?, deep_wrong = ?, deep_streak = ?,
                   deep_ease = ?, deep_interval = ?, deep_next_review_at = ?, deep_last_reviewed_at = ?
               WHERE user_id = ? AND word_id = ?`
            )
            .bind(inWrong, wrongFromQuick, wrongFromDeep, status, correct, wrong, streak, ease, interval, nextReview, nowIso, userId, wordId)
            .run();
        } else {
          await db
            .prepare(
              `UPDATE word_progress
               SET in_wrong_book = ?, wrong_from_quick = ?, wrong_from_deep = ?,
                   quick_status = ?, quick_correct = ?, quick_wrong = ?, quick_streak = ?,
                   quick_ease = ?, quick_interval = ?, quick_next_review_at = ?, quick_last_reviewed_at = ?
               WHERE user_id = ? AND word_id = ?`
            )
            .bind(inWrong, wrongFromQuick, wrongFromDeep, status, correct, wrong, streak, ease, interval, nextReview, nowIso, userId, wordId)
            .run();
        }

        if (taskType === "new" && seqId > 0) {
          const bpCol = isDeep ? "last_new_seq_deep" : "last_new_seq_quick";
          await db
            .prepare(`UPDATE app_state SET ${bpCol} = MAX(${bpCol}, ?), updated_at = ? WHERE user_id = ?`)
            .bind(seqId, nowIso, userId)
            .run();
        }
      } else if (quality < 5) {
        // 本轮重测中再次答错或标记不熟悉，同样累计到做错/不熟次数，便于后期做「易错词抽查」
        const wrongCol = track === "deep" ? "deep_wrong" : "quick_wrong";
        await db
          .prepare(`UPDATE word_progress SET ${wrongCol} = ${wrongCol} + 1 WHERE user_id = ? AND word_id = ?`)
          .bind(userId, wordId)
          .run();
      }

      return json({ ok: true });
    }

    // 6. Finish quiz session
    if (path === "/session/finish" && method === "POST") {
      const body = await request.json();
      const sessionId = Number(body.session_id);
      const correctCount = Math.max(0, Number(body.correct_count) || 0);
      const nowIso = new Date().toISOString();
      if (sessionId) {
        await db
          .prepare("UPDATE quiz_sessions SET correct_count = ?, finished_at = ? WHERE id = ? AND user_id = ?")
          .bind(correctCount, nowIso, sessionId, userId)
          .run();
      }
      return json({ ok: true });
    }

    // 7. Toggle vocab book (is_starred) / wrong book
    const toggleMatch = path.match(/^\/word\/(\d+)\/toggle$/);
    if (toggleMatch && method === "POST") {
      const wordId = Number(toggleMatch[1]);
      const body = await request.json();
      await db
        .prepare("INSERT OR IGNORE INTO word_progress (user_id, word_id) VALUES (?, ?)")
        .bind(userId, wordId)
        .run();
      if (body.field === "is_starred" || body.field === "vocab_book") {
        if (typeof body.value === "boolean") {
          await db
            .prepare("UPDATE word_progress SET is_starred = ? WHERE user_id = ? AND word_id = ?")
            .bind(body.value ? 1 : 0, userId, wordId)
            .run();
        } else {
          await db
            .prepare("UPDATE word_progress SET is_starred = CASE WHEN is_starred = 1 THEN 0 ELSE 1 END WHERE user_id = ? AND word_id = ?")
            .bind(userId, wordId)
            .run();
        }
      } else if (body.field === "in_wrong_book") {
        await db
          .prepare(
            `UPDATE word_progress
             SET in_wrong_book = CASE WHEN in_wrong_book = 1 THEN 0 ELSE 1 END,
                 wrong_from_quick = CASE WHEN in_wrong_book = 1 THEN 0 ELSE wrong_from_quick END,
                 wrong_from_deep = CASE WHEN in_wrong_book = 1 THEN 0 ELSE wrong_from_deep END
             WHERE user_id = ? AND word_id = ?`
          )
          .bind(userId, wordId)
          .run();
      }
      const row = await db
        .prepare("SELECT is_starred, in_wrong_book FROM word_progress WHERE user_id = ? AND word_id = ?")
        .bind(userId, wordId)
        .first();
      return json({
        is_starred: Boolean(row?.is_starred),
        in_wrong_book: Boolean(row?.in_wrong_book),
      });
    }

    // 8. Dictionary lookup & Vocab Book list (supports limit up to 500 for autoplay)
    if (path === "/words" && method === "GET") {
      const q = (url.searchParams.get("q") || "").trim();
      const filter = url.searchParams.get("filter") || "all";
      const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
      const limit = Math.min(500, Math.max(10, Number(url.searchParams.get("limit")) || 30));
      const offset = (page - 1) * limit;

      const conds = [];
      const binds = [];
      if (q) {
        conds.push("(w.word LIKE ? OR w.raw_translation LIKE ?)");
        binds.push(`%${q}%`, `%${q}%`);
      }
      if (filter === "wrong") conds.push("p.in_wrong_book = 1");
      else if (filter === "vocab_book" || filter === "starred") conds.push("p.is_starred = 1");
      else if (filter === "quick_mastered") conds.push("p.quick_status = 'mastered'");
      else if (filter === "deep_mastered") conds.push("p.deep_status = 'mastered'");

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const res = await db
        .prepare(`${WORD_SELECT} ${where} ORDER BY w.seq_id ASC LIMIT ? OFFSET ?`)
        .bind(userId, ...binds, limit, offset)
        .all();
      const countRow = await db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM words w LEFT JOIN word_progress p ON p.word_id = w.id AND p.user_id = ? ${where}`
        )
        .bind(userId, ...binds)
        .first();

      return json({
        total: countRow?.cnt || 0,
        page,
        limit,
        words: (res.results || []).map(hydrateWord),
      });
    }

    // 9. Study history
    if (path === "/history" && method === "GET") {
      const res = await db
        .prepare("SELECT * FROM quiz_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 30")
        .bind(userId)
        .all();
      return json({ sessions: res.results || [] });
    }

    const histDetail = path.match(/^\/history\/(\d+)$/);
    if (histDetail && method === "GET") {
      const sid = Number(histDetail[1]);
      const res = await db
        .prepare(
          `SELECT r.*, w.seq_id, w.word, w.phonetic, w.raw_translation
           FROM quiz_records r
           JOIN words w ON w.id = r.word_id
           WHERE r.session_id = ? AND r.user_id = ?
           ORDER BY r.id ASC`
        )
        .bind(sid, userId)
        .all();
      return json({ records: res.results || [] });
    }

    return json({ error: "接口不存在" }, 404);
  } catch (err) {
    return json({ error: err?.message || String(err) }, 500);
  }
}
