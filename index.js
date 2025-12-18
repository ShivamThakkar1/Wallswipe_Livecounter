const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const mongoose = require('mongoose');

// Configuration
const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;
const CHANNEL_ID = process.env.CHANNEL_ID; // e.g., @yourchannel or -100123456789
const ADMIN_IDS = process.env.ADMIN_IDS ? process.env.ADMIN_IDS.split(',').map(id => parseInt(id.trim())) : [];
const PORT = process.env.PORT || 3000;

// Initialize bot with polling
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// Express server for Render
const app = express();
app.get('/', (req, res) => res.send('Bot is running!'));
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

// MongoDB Schema
const BotDataSchema = new mongoose.Schema({
  channelId: { type: String, required: true, unique: true },
  liveSubs: { type: Number, default: 0 },
  goal: { type: Number, default: 1000 },
  previousGoal: { type: Number, default: 0 }, // Track previous milestone for progress calculation
  autoIncrement: { type: Number, default: 0 }, // 0 means disabled
  announceInChannel: { type: Boolean, default: true }, // Announce milestone achievements in channel
  pinnedMessageId: { type: Number, default: null },
  lastMessageText: { type: String, default: '' }, // Track last message to avoid duplicate updates
  lastUpdated: { type: Date, default: Date.now }
});

const BotData = mongoose.model('BotData', BotDataSchema);

// Connect to MongoDB
mongoose.connect(MONGO_URI)
  .then(() => console.log('MongoDB connected'))
  .catch(err => console.error('MongoDB connection error:', err));

// Helper function to generate progress bar (milestone-based)
function generateProgressBar(current, goal, previousGoal) {
  // Calculate progress between previous milestone and current goal
  const range = goal - previousGoal;
  const progress = current - previousGoal;
  const percentage = Math.min(Math.max((progress / range) * 100, 0), 100);
  
  const filledBars = Math.floor(percentage / 20);
  const emptyBars = 5 - filledBars;
  return '▰'.repeat(filledBars) + '▱'.repeat(emptyBars);
}

// Helper function to format number with K suffix
function formatNumber(num) {
  if (num >= 1000) {
    return (num / 1000).toFixed(1) + 'K';
  }
  return num.toString();
}

// Generate message text
function generateMessage(liveSubs, goal, previousGoal) {
  const left = Math.max(goal - liveSubs, 0);
  const progressBar = generateProgressBar(liveSubs, goal, previousGoal);
  const goalFormatted = formatNumber(goal);
  
  return `⟦ ⏳ ${left} Left | 📈 Live Subs ${liveSubs} ${progressBar} ${goalFormatted} 🎯 ⟧`;
}

// Initialize or get bot data
async function getBotData() {
  let data = await BotData.findOne({ channelId: CHANNEL_ID });
  
  if (!data) {
    // Get initial subscriber count
    try {
      const chatMember = await bot.getChatMemberCount(CHANNEL_ID);
      data = new BotData({
        channelId: CHANNEL_ID,
        liveSubs: chatMember,
        goal: 1000
      });
      await data.save();
    } catch (error) {
      console.error('Error getting initial subscriber count:', error);
      data = new BotData({
        channelId: CHANNEL_ID,
        liveSubs: 0,
        goal: 1000
      });
      await data.save();
    }
  }
  
  return data;
}

// Check and update goal if reached
async function checkAndUpdateGoal(data) {
  if (data.autoIncrement > 0 && data.liveSubs >= data.goal) {
    const oldGoal = data.goal;
    data.previousGoal = oldGoal; // Set previous milestone
    data.goal += data.autoIncrement;
    await data.save();
    
    console.log(`🎯 Goal reached! Updated from ${oldGoal} to ${data.goal}`);
    
    // Announce in channel if enabled
    if (data.announceInChannel) {
      const announcement = 
        `🎉 *Milestone Achieved!* 🎉\n\n` +
        `We've reached *${formatNumber(oldGoal)}* subscribers! 🚀\n\n` +
        `Thank you for being part of our amazing community! ❤️\n\n` +
        `🎯 *Next Goal:* ${formatNumber(data.goal)} subscribers\n` +
        `💪 Let's keep growing together!`;
      
      try {
        await bot.sendMessage(CHANNEL_ID, announcement, { parse_mode: 'Markdown' });
      } catch (e) {
        console.error('Failed to send channel announcement:', e);
      }
    }
    
    // Notify admins via DM
    const adminMsg = `🎉 *Goal Reached!*\n\nOld Goal: ${oldGoal}\nNew Goal: ${data.goal}\nAuto-increment: +${data.autoIncrement}`;
    for (const adminId of ADMIN_IDS) {
      try {
        await bot.sendMessage(adminId, adminMsg, { parse_mode: 'Markdown' });
      } catch (e) {
        console.error(`Failed to notify admin ${adminId}:`, e);
      }
    }
  }
}

// Update pinned message
async function updatePinnedMessage() {
  try {
    const data = await getBotData();
    
    // Check if goal is reached and auto-increment is enabled
    await checkAndUpdateGoal(data);
    
    const messageText = generateMessage(data.liveSubs, data.goal, data.previousGoal);
    
    // Skip update if message text hasn't changed
    if (data.lastMessageText === messageText && data.pinnedMessageId) {
      console.log('Message unchanged, skipping update');
      return;
    }
    
    if (data.pinnedMessageId) {
      // Edit existing message
      try {
        await bot.editMessageText(messageText, {
          chat_id: CHANNEL_ID,
          message_id: data.pinnedMessageId
        });
        data.lastMessageText = messageText;
        await data.save();
      } catch (error) {
        // If editing fails (message deleted), create new one
        if (error.response && error.response.body && error.response.body.description.includes('message to edit not found')) {
          console.log('Pinned message not found, creating new one');
          data.pinnedMessageId = null;
          await updatePinnedMessage();
        } else if (!error.response || !error.response.body || !error.response.body.description.includes('message is not modified')) {
          // Only throw if it's not the "not modified" error
          throw error;
        }
      }
    } else {
      // Send new message and pin it
      const message = await bot.sendMessage(CHANNEL_ID, messageText);
      await bot.pinChatMessage(CHANNEL_ID, message.message_id, { disable_notification: true });
      
      data.pinnedMessageId = message.message_id;
      data.lastMessageText = messageText;
      await data.save();
    }
    
    console.log(`Updated message: ${messageText}`);
  } catch (error) {
    console.error('Error updating pinned message:', error);
  }
}

// Handle new members
bot.on('new_chat_members', async (msg) => {
  if (msg.chat.id.toString() === CHANNEL_ID.toString() || 
      msg.chat.username === CHANNEL_ID.replace('@', '')) {
    try {
      const data = await getBotData();
      data.liveSubs += msg.new_chat_members.length;
      data.lastUpdated = new Date();
      await data.save();
      
      await updatePinnedMessage();
    } catch (error) {
      console.error('Error handling new member:', error);
    }
  }
});

// Handle left members
bot.on('left_chat_member', async (msg) => {
  if (msg.chat.id.toString() === CHANNEL_ID.toString() || 
      msg.chat.username === CHANNEL_ID.replace('@', '')) {
    try {
      const data = await getBotData();
      data.liveSubs = Math.max(data.liveSubs - 1, 0);
      data.lastUpdated = new Date();
      await data.save();
      
      await updatePinnedMessage();
    } catch (error) {
      console.error('Error handling left member:', error);
    }
  }
});

// Admin commands in DM
bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (ADMIN_IDS.includes(chatId)) {
    bot.sendMessage(chatId, 
      '🤖 *Live Counter Bot - Admin Panel*\n\n' +
      'Commands:\n' +
      '/setgoal [number] - Set subscriber goal\n' +
      '/autogoal [number] - Set auto-increment (0 to disable)\n' +
      '/announce [on/off] - Toggle milestone announcements in channel\n' +
      '/stats - View current statistics\n' +
      '/sync - Sync with actual subscriber count\n' +
      '/reset - Reset and recreate pinned message',
      { parse_mode: 'Markdown' }
    );
  } else {
    bot.sendMessage(chatId, 'This bot manages live subscriber counts for channels.');
  }
});

// Set goal command
bot.onText(/\/setgoal (\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  const newGoal = parseInt(match[1]);
  
  try {
    const data = await getBotData();
    
    // If setting a new goal manually, set previous goal to current subs
    if (newGoal !== data.goal) {
      data.previousGoal = data.liveSubs;
    }
    
    data.goal = newGoal;
    await data.save();
    
    await updatePinnedMessage();
    bot.sendMessage(chatId, `✅ Goal set to ${newGoal} subscribers!`);
  } catch (error) {
    console.error('Error setting goal:', error);
    bot.sendMessage(chatId, '❌ Error setting goal. Please try again.');
  }
});

// Auto goal increment command
bot.onText(/\/autogoal (\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  const increment = parseInt(match[1]);
  
  try {
    const data = await getBotData();
    data.autoIncrement = increment;
    await data.save();
    
    if (increment === 0) {
      bot.sendMessage(chatId, '✅ Auto-increment disabled!');
    } else {
      bot.sendMessage(chatId, 
        `✅ Auto-increment enabled!\n\n` +
        `When goal is reached, it will automatically increase by ${increment} subscribers.\n` +
        `Example: ${data.goal} → ${data.goal + increment} → ${data.goal + increment * 2}`
      );
    }
  } catch (error) {
    console.error('Error setting auto-increment:', error);
    bot.sendMessage(chatId, '❌ Error setting auto-increment. Please try again.');
  }
});

// Toggle channel announcements
bot.onText(/\/announce (on|off)/, async (msg, match) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  const setting = match[1].toLowerCase();
  
  try {
    const data = await getBotData();
    data.announceInChannel = (setting === 'on');
    await data.save();
    
    if (data.announceInChannel) {
      bot.sendMessage(chatId, 
        '✅ Channel announcements enabled!\n\n' +
        'When a milestone is reached, a celebration message will be posted in the channel.'
      );
    } else {
      bot.sendMessage(chatId, 
        '✅ Channel announcements disabled!\n\n' +
        'Milestone achievements will only be notified to admins via DM.'
      );
    }
  } catch (error) {
    console.error('Error toggling announcements:', error);
    bot.sendMessage(chatId, '❌ Error changing announcement settings.');
  }
});

// Stats command
bot.onText(/\/stats/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  try {
    const data = await getBotData();
    const left = Math.max(data.goal - data.liveSubs, 0);
    const range = data.goal - data.previousGoal;
    const progress = data.liveSubs - data.previousGoal;
    const percentage = range > 0 ? Math.min(Math.max((progress / range) * 100, 0), 100).toFixed(1) : 0;
    
    const autoStatus = data.autoIncrement > 0 
      ? `🔄 Auto-increment: +${data.autoIncrement} (enabled)` 
      : `🔄 Auto-increment: Disabled`;
    
    const announceStatus = data.announceInChannel
      ? `📢 Channel announcements: Enabled`
      : `📢 Channel announcements: Disabled`;
    
    bot.sendMessage(chatId,
      `📊 *Current Statistics*\n\n` +
      `👥 Live Subscribers: ${data.liveSubs}\n` +
      `🎯 Current Goal: ${data.goal}\n` +
      `📍 Previous Milestone: ${data.previousGoal}\n` +
      `⏳ Left to Goal: ${left}\n` +
      `📈 Milestone Progress: ${percentage}%\n` +
      `${autoStatus}\n` +
      `${announceStatus}\n` +
      `🕐 Last Updated: ${data.lastUpdated.toLocaleString()}`,
      { parse_mode: 'Markdown' }
    );
  } catch (error) {
    console.error('Error getting stats:', error);
    bot.sendMessage(chatId, '❌ Error retrieving stats.');
  }
});

// Sync command (gets actual subscriber count)
bot.onText(/\/sync/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  try {
    const actualCount = await bot.getChatMemberCount(CHANNEL_ID);
    const data = await getBotData();
    
    data.liveSubs = actualCount;
    data.lastUpdated = new Date();
    await data.save();
    
    await updatePinnedMessage();
    bot.sendMessage(chatId, `✅ Synced! Current subscribers: ${actualCount}`);
  } catch (error) {
    console.error('Error syncing:', error);
    bot.sendMessage(chatId, '❌ Error syncing subscriber count.');
  }
});

// Reset command (recreates pinned message)
bot.onText(/\/reset/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  try {
    const data = await getBotData();
    
    // Unpin old message if exists
    if (data.pinnedMessageId) {
      try {
        await bot.unpinChatMessage(CHANNEL_ID, { message_id: data.pinnedMessageId });
      } catch (e) {
        console.log('Old message already unpinned or deleted');
      }
    }
    
    data.pinnedMessageId = null;
    await data.save();
    
    await updatePinnedMessage();
    bot.sendMessage(chatId, '✅ Pinned message reset successfully!');
  } catch (error) {
    console.error('Error resetting message:', error);
    bot.sendMessage(chatId, '❌ Error resetting pinned message.');
  }
});

// Initialize on startup
(async () => {
  try {
    console.log('Bot starting...');
    await getBotData();
    await updatePinnedMessage();
    console.log('Bot initialized successfully!');
  } catch (error) {
    console.error('Error initializing bot:', error);
  }
})();

// Error handling
bot.on('polling_error', (error) => {
  console.error('Polling error:', error);
});

process.on('unhandledRejection', (error) => {
  console.error('Unhandled rejection:', error);
});
