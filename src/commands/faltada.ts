import { ChatInputCommandInteraction, GuildMember, VoiceBasedChannel } from "discord.js";
import { SILENT } from "../utils";
import { torrente } from "../torrente";
import { isFaltadaConfigured, soltarFaltada } from "../faltada";

export async function handleFaltada(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!isFaltadaConfigured()) {
    await interaction.reply({ content: "Las faltadas no están configuradas, chaval. Faltan las API keys.", ephemeral: true });
    return;
  }

  const member = interaction.member as GuildMember | null;
  const voiceChannel = member?.voice.channel as VoiceBasedChannel | null;
  if (!voiceChannel) {
    await interaction.reply({ content: torrente("error_no_voice"), ephemeral: true });
    return;
  }

  const user = interaction.options.getUser("victima");
  let victim: GuildMember | undefined;
  if (user) {
    victim = voiceChannel.members.get(user.id);
    if (!victim) {
      await interaction.reply({ content: "Ese pringao no está en tu canal de voz.", ephemeral: true });
      return;
    }
  }

  await interaction.deferReply(SILENT);
  const text = await soltarFaltada(voiceChannel, victim);
  if (text === null) {
    await interaction.editReply("Ahora estoy ocupao, coño. Espérate un rato.");
    return;
  }
  await interaction.editReply(`🗣️ ${text}`);
}
