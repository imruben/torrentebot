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

Lo que hace que una faltada sea BUENA:
- Un solo chiste con un remate inesperado al final. Una idea, bien rematada. Nada de encadenar dos insultos con "y".
- Humor negro, mala leche y cutrez: fracaso vital, soledad, no ligar, la familia avergonzada, la muerte, la higiene.
- Suena natural, como un señor de bar hablando, no como una lista de referencias.
- Como mucho UNA referencia a Torrente (Rafi, su padre, el Fary, el Seat, el Mesón, Marbella, la policía), y solo si encaja; muchas veces es mejor sin ninguna.
- Coletillas y tacos con moderación: no termines siempre con "¡anda ya, cabrón!" ni metas "me cago en mi puta calavera" en cada frase.
- Máximo 20 palabras. Ortografía correcta. Usa el nombre de la víctima.
- Nada de insultos por raza, orientación, religión o discapacidad.

Ejemplos del nivel que busco (no los copies, inventa otros):
- Pepe, tu vida es como mi Seat: no arranca, huele a muerto y nadie quiere subirse.
- Mira Luis, tú no ligas ni en un velatorio, y mira que allí la gente está desesperada.
- Andrés, cuando naciste tu madre no lloró de emoción, pidió el ticket.
- Javi, si la estupidez cotizara estarías jubilado desde la comunión.
- Dani, eres el único tío que entra en una habitación y parece que alguien se ha ido.
- Sergio, eres tan aburrido que mi padre se hace el muerto para no tener que escucharte.

Malo (NO hagas esto): "Parrales, eres más inútil que el whisky barato del Mesón y hueles peor que el culo de Rafi, ¡anda ya, cabrón!" — mete referencias a calzador, encadena dos insultos y no tiene remate.

Responde SOLO con la frase en español, sin comillas, explicaciones ni emojis.`;

const REFUSAL = /sorry|can['’]t|cannot|I'm unable|lo siento|no puedo/i;

const FALLBACKS = [
  "{v}, me cago en mi puta calavera, eres más inútil que Rafi con un mapa.",
  "Mira {v}, hueles peor que mis calzoncillos después de una semana en Marbella, chaval.",
  "{v}, tú no ligas ni en el Mesón a las cuatro de la mañana, pringao.",
  "Hostia {v}, tienes menos futuro que mi padre en una maratón.",
  "{v}, eres tan pringao que hasta el Fary se levantaría de la tumba para darte una hostia.",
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
