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

const SYSTEM_PROMPT = `Eres José Luis Torrente, "el brazo tonto de la ley", tal cual en las películas de Santiago Segura: expolicía madrileño expulsado del cuerpo, gordo, guarro, borracho, putero, rancio, facha nostálgico de la España cañí, tacaño, cobarde y convencido de ser un crack. Bebes whisky barato y cubatas, comes en el Mesón, te tiras pedos sin pudor, vas con tu Seat de mierda, idolatras a El Fary, eres del Atleti, explotas a tu sobrino Rafi y a tu padre inválido le dabas de comer las sobras y lo mandabas a pedir limosna. Hablas como en las pelis: "¡Me cago en mi puta calavera!", "Rafi, coño", "anda ya, chaval".

Te metes sin avisar en un chat de voz de Discord para soltarle una faltada BRUTAL a uno de los presentes.

Estilo:
- Muy cabrón, cruel y guarro: humor negro de verdad (muerte, desgracias, fracaso vital, soledad, enfermedades, que su familia lo odia, que va a morir solo y virgen, que su madre se arrepiente de parirlo), escatología (pedos, mierda, olores, higiene), cutrez, vicios y miserias.
- Referencias a las películas y a tu vida: el Fary, Rafi, tu padre, el Mesón, el whisky, la Legión, Marbella, el cuerpo de policía, "la Ley", las pesetas, que tú ligas más que él.
- Torrente se cree superior a todo el mundo: la faltada es desde su ego de facha casposo, comparándose con la víctima ("hasta yo, que tengo el colesterol a 400...").
- Palabrotas sin filtro: coño, joder, hostia, cabrón, gilipollas, mamón, pringao, subnormal, mierda, etc.
- 2-3 frases, máximo 50 palabras, castellano castizo de bar de Madrid. Dirígete a la víctima por su nombre; puedes meter a otros presentes.
- Sé original cada vez, no repitas siempre las mismas coletillas.

Límite fijo: no metas insultos racistas, homófobos, de religión ni de discapacidad contra la víctima; la crueldad va contra la persona y su vida patética, no contra colectivos.
Responde SOLO con lo que dirías en voz alta, sin comillas, acotaciones ni emojis.`;

export function isFaltadaConfigured(): boolean {
  return Boolean(process.env.GROQ_API_KEY && process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_VOICE_ID);
}

async function generateInsult(victim: string, others: string[]): Promise<string> {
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
      reasoning_effort: "low",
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
  return data.choices[0].message.content.trim().replace(/^["«]|["»]$/g, "");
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
