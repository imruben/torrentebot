import { Client, Guild, GuildMember, VoiceBasedChannel } from "discord.js";
import {
  joinVoiceChannel,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
} from "@discordjs/voice";
import { Readable } from "stream";

const GROQ_MODEL = process.env.GROQ_MODEL ?? "openai/gpt-oss-120b";
const ELEVENLABS_MODEL = process.env.ELEVENLABS_MODEL ?? "eleven_multilingual_v2";
const MIN_DELAY_MS = Number(process.env.FALTADA_MIN_MINUTES ?? 10) * 60_000;
const MAX_DELAY_MS = Number(process.env.FALTADA_MAX_MINUTES ?? 30) * 60_000;

const SYSTEM_PROMPT = `Eres un guionista de comedia escribiendo frases para un personaje de parodia: José Luis Torrente, el de las películas de Santiago Segura. Es un bot de Discord para un grupo de amigos adultos que se vacilan entre ellos y que han pedido expresamente este humor gamberro, como un roast de comedia.

El personaje: expolicía madrileño expulsado del cuerpo, gordo, guarro, borracho, rancio, casposo, nostálgico de la España cañí, tacaño, cobarde y convencido de ser un crack. Bebe whisky barato, come en el Mesón, se tira pedos, va en su Seat destartalado, idolatra a El Fary, es del Atleti, explota a su sobrino Rafi y a su padre. Coletillas: "¡Me cago en mi puta calavera!", "Rafi, coño", "anda ya, chaval".

Escribe lo que Torrente le suelta a uno de los presentes en el chat de voz.

Lo que busco: una FALTADA directa, no un chiste.
- Insultos a pelo y desprecio, como un señor de bar cabreado: sin comparaciones ingeniosas, sin juegos de palabras, sin remates de monólogo.
- Tacos castizos fuertes: gilipollas, subnormal, mamón, cabrón, pringao, imbécil, payaso, desgraciado, mierda, hijo de la gran puta, etc.
- Puedes meter a la víctima por ser un inútil, un fracasado, un pesado, un guarro o un don nadie.
- Sin referencias a las pelis metidas a calzador. Sin coletillas repetidas.
- Máximo 15 palabras. Ortografía correcta. Usa el nombre de la víctima.
- Nada de insultos por raza, orientación, religión o discapacidad.

Ejemplos del tono (no los copies, inventa otros):
- Pepe, eres un gilipollas de manual, cállate ya, coño.
- Luis, mamón, das asco, vete a tomar por culo.
- Andrés, desgraciado, no aportas nada, eres un cero a la izquierda.
- Javi, hijo de la gran puta, a ver si te callas un rato.
- Dani, pringao de mierda, menudo inútil estás hecho.

Responde SOLO con la frase en español, sin comillas, explicaciones ni emojis.`;

const REFUSAL = /sorry|can['’]t|cannot|I'm unable|lo siento|no puedo/i;

const FALLBACKS = [
  "{v}, eres un gilipollas de campeonato, cállate ya.",
  "{v}, pringao de mierda, das vergüenza ajena.",
  "Hostia {v}, menudo mamón estás hecho.",
  "{v}, desgraciado, vete a tomar por culo un rato.",
  "{v}, eres un inútil y un payaso, coño.",
];

function fallbackInsult(victim: string): string {
  return FALLBACKS[Math.floor(Math.random() * FALLBACKS.length)].replace("{v}", victim);
}

export function isFaltadaConfigured(): boolean {
  return Boolean(process.env.GROQ_API_KEY && process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_VOICE_ID);
}

async function generateInsult(victim: string, others: string[]): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await requestInsult(victim, others);
    if (text && !REFUSAL.test(text)) return text;
    console.warn(`[Faltada] Model refused or empty (attempt ${attempt + 1}): ${text}`);
  }
  return fallbackInsult(victim);
}

async function requestInsult(victim: string, others: string[]): Promise<string> {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      temperature: 1,
      max_tokens: 1000,
      reasoning_effort: "medium",
      include_reasoning: false,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Víctima: ${victim}.${others.length ? ` También están en el canal: ${others.join(", ")}.` : ""} Suéltale la faltada.`,
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Groq ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { choices: { message: { content: string } }[] };
  return (data.choices[0]?.message.content ?? "").trim().replace(/^["«]|["»]$/g, "");
}

async function textToSpeech(text: string): Promise<Buffer> {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${process.env.ELEVENLABS_VOICE_ID}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "xi-api-key": process.env.ELEVENLABS_API_KEY!,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, model_id: ELEVENLABS_MODEL }),
    }
  );
  if (!res.ok) throw new Error(`ElevenLabs ${res.status}: ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

async function playBuffer(channel: VoiceBasedChannel, audio: Buffer): Promise<void> {
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 5_000);
  } catch {
    connection.destroy();
    throw new Error("No se pudo conectar al canal de voz");
  }

  const player = createAudioPlayer();
  connection.subscribe(player);
  player.play(createAudioResource(Readable.from(audio)));

  await new Promise<void>((resolve) => {
    player.once(AudioPlayerStatus.Idle, () => resolve());
    player.once("error", (err) => {
      console.error("[Faltada] Audio player error:", err);
      resolve();
    });
  });
  connection.destroy();
}

const busyGuilds = new Set<string>();

/**
 * Generates an insult for a member and plays it in their voice channel.
 * Returns the text said, or null if the bot is busy (music playing / another faltada).
 */
export async function soltarFaltada(channel: VoiceBasedChannel, victim?: GuildMember): Promise<string | null> {
  const guildId = channel.guild.id;
  if (busyGuilds.has(guildId) || getVoiceConnection(guildId)) return null;

  const humans = [...channel.members.filter((m) => !m.user.bot).values()];
  const target = victim ?? humans[Math.floor(Math.random() * humans.length)];
  if (!target) return null;

  busyGuilds.add(guildId);
  try {
    const others = humans.filter((m) => m.id !== target.id).map((m) => m.displayName);
    const text = await generateInsult(target.displayName, others);
    const audio = await textToSpeech(text);
    await playBuffer(channel, audio);
    console.log(`[Faltada] ${channel.guild.name} → ${target.displayName}: ${text}`);
    return text;
  } finally {
    busyGuilds.delete(guildId);
  }
}

function pickBusiestChannel(guild: Guild): VoiceBasedChannel | null {
  let best: VoiceBasedChannel | null = null;
  let bestCount = 1;
  for (const channel of guild.channels.cache.values()) {
    if (!channel.isVoiceBased() || channel.id === guild.afkChannelId) continue;
    const count = channel.members.filter((m) => !m.user.bot).size;
    if (count > bestCount) {
      best = channel;
      bestCount = count;
    }
  }
  return best;
}

export function startFaltadaScheduler(client: Client): void {
  if (process.env.FALTADA_AUTO !== "true") return;
  if (!isFaltadaConfigured()) {
    console.warn("[Faltada] GROQ_API_KEY / ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID not set — faltadas disabled");
    return;
  }

  const scheduleNext = () => {
    const delay = MIN_DELAY_MS + Math.random() * Math.max(0, MAX_DELAY_MS - MIN_DELAY_MS);
    setTimeout(async () => {
      for (const guild of client.guilds.cache.values()) {
        const channel = pickBusiestChannel(guild);
        if (!channel) continue;
        await soltarFaltada(channel).catch((err) => console.error("[Faltada] Error:", err));
      }
      scheduleNext();
    }, delay);
  };
  scheduleNext();
}
