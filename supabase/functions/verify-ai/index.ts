import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

/**
 * verify-ai — chiede a Gemini quali opzioni sono corrette e le confronta con
 * quelle segnate nel quiz.
 *
 * Request  (POST JSON):
 *   { question: string, options: string[], marked_correct?: number[], cert?: string }
 *   marked_correct = indici 0-based delle opzioni segnate come corrette.
 *
 * Response 200 (letta da verifyAI() in certquiz.html):
 *   {
 *     text: string,            // testo già formattato da mostrare (righe separate da \n)
 *     is_correct: boolean|null,// true = AI concorda, false = discorda, null = niente da confrontare
 *     ai_correct: number[],    // indici scelti dall'AI
 *     marked_correct: number[],
 *     confidence: "alta"|"media"|"bassa",
 *     explanation: string,
 *   }
 * Response di errore: { error: string } con status 4xx/5xx.
 */

const GEMINI_MODEL = "gemini-2.5-flash";
const MAX_OPTIONS = 10;
const MAX_TEXT = 6000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const letter = (i: number) => String.fromCharCode(65 + i);

const NUMBER_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, due: 2, tre: 3, quattro: 4 };

/** Ricava dal testo quante risposte vanno scelte ("Choose two", "Select 3", "Which two ..."). */
function expectedCount(question: string): number | null {
  const m = question.toLowerCase().match(
    /\b(?:choose|select|pick|which|scegli|seleziona|quali)\s+(two|three|four|due|tre|quattro|[2-4])\b/,
  );
  if (!m) return null;
  return NUMBER_WORDS[m[1]] ?? parseInt(m[1], 10);
}

function buildPrompt(cert: string, question: string, options: string[], count: number | null) {
  const optsText = options.map((o, i) => `${letter(i)}. ${o}`).join("\n");
  const countRule = count
    ? `La domanda richiede ESATTAMENTE ${count} risposte: seleziona esattamente ${count} lettere.`
    : `Seleziona una sola lettera, a meno che la domanda chieda esplicitamente più risposte.`;

  return `Sei un esperto Salesforce che prepara candidati alla certificazione "${cert}".
Individua le opzioni corrette per la domanda d'esame qui sotto, ragionando sul comportamento documentato della piattaforma Salesforce.

REGOLE:
- ${countRule}
- Valuta ogni opzione rispetto allo scenario: conta la soluzione più adatta/raccomandata da Salesforce, non solo una tecnicamente possibile.
- confidence: "alta" se la risposta discende chiaramente dalla documentazione, "media" se c'è un'interpretazione, "bassa" se la domanda è ambigua o non sei sicuro.
- explanation: in italiano, 3-5 frasi (80-140 parole), testo semplice senza elenchi né markdown; spiega perché le opzioni scelte sono corrette e perché le altre principali no.
- Non citare URL.

DOMANDA:
${question}

OPZIONI:
${optsText}`;
}

const responseSchema = {
  type: "OBJECT",
  properties: {
    correct: { type: "ARRAY", items: { type: "STRING" }, description: "Lettere delle opzioni corrette, es. [\"A\",\"C\"]" },
    confidence: { type: "STRING", enum: ["alta", "media", "bassa"] },
    explanation: { type: "STRING" },
  },
  required: ["correct", "confidence", "explanation"],
  propertyOrdering: ["correct", "confidence", "explanation"],
};

/** Converte lettere ("A", "b", "C.") in indici validi, ordinati e senza duplicati. */
function lettersToIdx(letters: unknown[], n: number): number[] {
  const out = new Set<number>();
  for (const l of letters) {
    const c = String(l).trim().toUpperCase().charCodeAt(0) - 65;
    if (c >= 0 && c < n) out.add(c);
  }
  return [...out].sort((a, b) => a - b);
}

function formatText(p: {
  ai: number[];
  marked: number[];
  isCorrect: boolean | null;
  confidence: string;
  explanation: string;
  expected: number | null;
}) {
  const fmt = (idx: number[]) => (idx.length ? idx.map(letter).join(", ") : "nessuna");
  const lines: string[] = [];

  if (p.isCorrect === true) {
    lines.push(`✅ L'AI concorda con la risposta segnata: ${fmt(p.marked)}`);
  } else if (p.isCorrect === false) {
    lines.push(`⚠️ L'AI indica ${fmt(p.ai)}, nel quiz è segnata ${fmt(p.marked)}`);
  } else {
    lines.push(`Risposta secondo l'AI: ${fmt(p.ai)}`);
  }
  lines.push(`Confidenza: ${p.confidence}`);
  if (p.expected && p.ai.length !== p.expected) {
    lines.push(`Nota: la domanda chiede ${p.expected} risposte, l'AI ne ha indicate ${p.ai.length}.`);
  }
  lines.push("", p.explanation.trim());
  return lines.join("\n");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Metodo non consentito" }, 405);

  try {
    // --- Auth: solo utenti admin (stesso controllo della web app su user_roles) ---
    const authHeader = req.headers.get("Authorization") ?? "";
    const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await supa.auth.getUser();
    if (userErr || !userData?.user) return json({ error: "Devi effettuare il login" }, 401);
    const { data: roleData } = await supa
      .from("user_roles").select("role").eq("user_id", userData.user.id).maybeSingle();
    if (roleData?.role !== "admin") return json({ error: "Funzione riservata agli admin" }, 403);

    // --- Validazione input ---
    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Body JSON non valido" }, 400);
    }
    const question = typeof body?.question === "string" ? body.question.trim() : "";
    const options: string[] = Array.isArray(body?.options)
      ? body.options.map((o: unknown) => String(o ?? "").trim())
      : [];
    const cert = typeof body?.cert === "string" && body.cert.trim() ? body.cert.trim().slice(0, 120) : "Salesforce";
    const hasMarked = Array.isArray(body?.marked_correct);
    const marked: number[] = hasMarked
      ? [...new Set<number>(
        body.marked_correct.map(Number).filter((i: number) => Number.isInteger(i) && i >= 0 && i < options.length),
      )].sort((a, b) => a - b)
      : [];

    if (!question || options.length < 2) return json({ error: "Domanda o opzioni mancanti" }, 400);
    if (options.length > MAX_OPTIONS || question.length > MAX_TEXT || options.some((o) => o.length > MAX_TEXT)) {
      return json({ error: "Domanda o opzioni troppo lunghe" }, 400);
    }

    const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY");
    if (!GEMINI_KEY) return json({ error: "GEMINI_API_KEY non configurata" }, 500);

    const expected = expectedCount(question);

    // --- Chiamata Gemini ---
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 45000);
    let geminiRes: Response;
    try {
      geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: buildPrompt(cert, question, options, expected) }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 8192, // include i token di ragionamento
              thinkingConfig: { thinkingBudget: 4096 },
              responseMimeType: "application/json",
              responseSchema,
            },
          }),
        },
      );
    } catch (e) {
      const aborted = (e as Error).name === "AbortError";
      return json({ error: aborted ? "Timeout: Gemini non ha risposto in tempo" : `Chiamata a Gemini fallita: ${(e as Error).message}` }, 502);
    } finally {
      clearTimeout(timeoutId);
    }

    const geminiData: any = await geminiRes.json().catch(() => null);
    if (!geminiRes.ok) {
      console.error("gemini_api_error", geminiRes.status, JSON.stringify(geminiData));
      return json({ error: `Errore Gemini (${geminiRes.status}): ${geminiData?.error?.message ?? "risposta non valida"}` }, 502);
    }

    const cand = geminiData?.candidates?.[0];
    const finish = cand?.finishReason;
    const raw = (cand?.content?.parts ?? [])
      .filter((p: any) => !p.thought && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("");

    if (!raw) {
      const reason = geminiData?.promptFeedback?.blockReason ?? finish ?? "risposta vuota";
      return json({ error: `Gemini non ha restituito una risposta (${reason})` }, 502);
    }

    let parsed: { correct?: unknown[]; confidence?: string; explanation?: string };
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.error("gemini_bad_json", finish, raw);
      return json({ error: finish === "MAX_TOKENS" ? "Risposta di Gemini troncata, riprova" : "Risposta di Gemini non interpretabile" }, 502);
    }

    const ai = lettersToIdx(Array.isArray(parsed.correct) ? parsed.correct : [], options.length);
    if (!ai.length) return json({ error: "Gemini non ha indicato nessuna opzione valida" }, 502);

    const confidence = ["alta", "media", "bassa"].includes(parsed.confidence ?? "") ? parsed.confidence! : "bassa";
    const explanation = String(parsed.explanation ?? "").trim();
    const isCorrect = hasMarked && marked.length
      ? ai.length === marked.length && ai.every((v, i) => v === marked[i])
      : null;

    return json({
      text: formatText({ ai, marked, isCorrect, confidence, explanation, expected }),
      is_correct: isCorrect,
      ai_correct: ai,
      marked_correct: marked,
      confidence,
      explanation,
    });
  } catch (e) {
    console.error("verify-ai unexpected", e);
    return json({ error: "Errore interno della funzione" }, 500);
  }
});
