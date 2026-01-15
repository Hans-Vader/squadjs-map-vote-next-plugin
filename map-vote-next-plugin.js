const BasePlugin = require('squad-server/plugins/base-plugin');
const fs = require('fs').promises;

class MapVoteNext extends BasePlugin {
  constructor(server, options, connectors) {
    super(server, options, connectors);

    this.options = {
      command: '!setnextvote',
      adminSteamIDs: [], // array of admin SteamIDs, e.g., ['76561198000000000']
      adminDiscordIDs: [], // array of admin Discord IDs, e.g., ['123456789012345678']
      layerVotingPath: '/path/to/LayerVoting.cfg', // configure the full path to LayerVoting.cfg
      ...options
    };

    this.discordClient = connectors.discord ? connectors.discord.client : null;

    this.on('chat_message', this.handleChat.bind(this));
    this.onDiscordMessage = this.onDiscordMessage.bind(this);
  }

  async mount() {
    if (this.discordClient) {
      this.discordClient.on('message', this.onDiscordMessage);
    }
  }

  async handleChat({ player, message, channel }) {
    if (channel !== 'ChatAll') return; // only handle all chat, adjust if needed

    const trimmedMessage = message.trim();
    if (!trimmedMessage.startsWith(this.options.command)) return;

    // Check if player is admin
    if (!this.options.adminSteamIDs.includes(player.steamID)) {
      await this.tell(player, 'You do not have permission to use this command.');
      return;
    }

    // Parse layers from message
    const args = trimmedMessage.slice(this.options.command.length).trim().split(/\s+/);
    if (args.length === 0) {
      await this.tell(player, 'Usage: !setnextvote <layer1|ex1|ex2> <layer2> ...');
      return;
    }

    // Generate config content
    const configContent = args.join('\n');

    try {
      // Write to LayerVoting.cfg
      await fs.writeFile(this.options.layerVotingPath, configContent, 'utf8');

      // Send RCON to clear next layer and enable voting
      await this.server.rcon.execute('AdminClearNextLayer');

      await this.tell(player, 'Next vote layers set successfully.');
    } catch (error) {
      console.error('Error setting next vote:', error);
      await this.tell(player, 'Error setting next vote: ' + error.message);
    }
  }

  async onDiscordMessage(message) {
    if (message.author.bot) return;

    const trimmedMessage = message.content.trim();
    if (!trimmedMessage.startsWith(this.options.command)) return;

    // Check if user is admin
    if (!this.options.adminDiscordIDs.includes(message.author.id)) {
      await message.reply('You do not have permission to use this command.');
      return;
    }

    // Parse layers from message
    const args = trimmedMessage.slice(this.options.command.length).trim().split(/\s+/);
    if (args.length === 0) {
      await message.reply('Usage: !setnextvote <layer1|ex1|ex2> <layer2> ...');
      return;
    }

    // Generate config content
    const configContent = args.join('\n');

    try {
      // Write to LayerVoting.cfg
      await fs.writeFile(this.options.layerVotingPath, configContent, 'utf8');

      // Send RCON to clear next layer and enable voting
      await this.server.rcon.execute('AdminClearNextLayer');

      await message.reply('Next vote layers set successfully.');
    } catch (error) {
      console.error('Error setting next vote:', error);
      await message.reply('Error setting next vote: ' + error.message);
    }
  }

  tell(player, message) {
    return this.server.rcon.execute(`AdminWhisper ${player.id} "${message}"`);
  }
}

module.exports = MapVoteNext;const BasePlugin = require('squad-server/plugins/base-plugin');
const fs = require('fs').promises;

class MapVoteNext extends BasePlugin {
  constructor(server, options, connectors) {
    super(server, options, connectors);

    this.options = {
      command: '!setnextvote',
      adminSteamIDs: [], // array of admin SteamIDs, e.g., ['76561198000000000']
      adminDiscordIDs: [], // array of admin Discord IDs, e.g., ['123456789012345678']
      layerVotingPath: '/path/to/LayerVoting.cfg', // configure the full path to LayerVoting.cfg
      ...options
    };

    this.discordClient = connectors.discord ? connectors.discord.client : null;

    this.on('chat_message', this.handleChat.bind(this));
    this.onDiscordMessage = this.onDiscordMessage.bind(this);
  }

  async mount() {
    if (this.discordClient) {
      this.discordClient.on('message', this.onDiscordMessage);
    }
  }

  async handleChat({ player, message, channel }) {
    if (channel !== 'ChatAll') return; // only handle all chat, adjust if needed

    const trimmedMessage = message.trim();
    if (!trimmedMessage.startsWith(this.options.command)) return;

    // Check if player is admin
    if (!this.options.adminSteamIDs.includes(player.steamID)) {
      await this.tell(player, 'You do not have permission to use this command.');
      return;
    }

    // Parse layers from message
    const args = trimmedMessage.slice(this.options.command.length).trim().split(/\s+/);
    if (args.length === 0) {
      await this.tell(player, 'Usage: !setnextvote <layer1|ex1|ex2> <layer2> ...');
      return;
    }

    // Generate config content
    const configContent = args.join('\n');

    try {
      // Write to LayerVoting.cfg
      await fs.writeFile(this.options.layerVotingPath, configContent, 'utf8');

      // Send RCON to clear next layer and enable voting
      await this.server.rcon.execute('AdminClearNextLayer');

      await this.tell(player, 'Next vote layers set successfully.');
    } catch (error) {
      console.error('Error setting next vote:', error);
      await this.tell(player, 'Error setting next vote: ' + error.message);
    }
  }

  async onDiscordMessage(message) {
    if (message.author.bot) return;

    const trimmedMessage = message.content.trim();
    if (!trimmedMessage.startsWith(this.options.command)) return;

    // Check if user is admin
    if (!this.options.adminDiscordIDs.includes(message.author.id)) {
      await message.reply('You do not have permission to use this command.');
      return;
    }

    // Parse layers from message
    const args = trimmedMessage.slice(this.options.command.length).trim().split(/\s+/);
    if (args.length === 0) {
      await message.reply('Usage: !setnextvote <layer1|ex1|ex2> <layer2> ...');
      return;
    }

    // Generate config content
    const configContent = args.join('\n');

    try {
      // Write to LayerVoting.cfg
      await fs.writeFile(this.options.layerVotingPath, configContent, 'utf8');

      // Send RCON to clear next layer and enable voting
      await this.server.rcon.execute('AdminClearNextLayer');

      await message.reply('Next vote layers set successfully.');
    } catch (error) {
      console.error('Error setting next vote:', error);
      await message.reply('Error setting next vote: ' + error.message);
    }
  }

  tell(player, message) {
    return this.server.rcon.execute(`AdminWhisper ${player.id} "${message}"`);
  }
}

module.exports = MapVoteNext;
