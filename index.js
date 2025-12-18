const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const mongoose = require('mongoose');

// Configuration
const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;
const CHANNEL_ID = process.env.CHANNEL_ID; // e.g., @yourchannel or -100123456789
const ADMIN_IDS = process.env.ADMIN_IDS ? process.env.ADMIN_IDS.split(',').map(id => parseInt(id.trim())) : [];
const PORT = process.env.PORT || 3000;
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL) || 300000; // Fallback check every 5 minutes

// Initialize bot with polling - MUST include chat_member for channel updates
const bot = new TelegramBot(BOT_TOKEN, { 
  polling: {
    allowed_updates: ['message', 'chat_member', 'my_chat_member']
  }
});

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
  pollInterval: { type: Number, default: 300000 }, // Fallback polling every 5 minutes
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

// Fallback: Periodic subscriber count checker (catches missed chat_member updates)
async function checkSubscriberCount() {
  try {
    const data = await getBotData();
    const currentCount = await bot.getChatMemberCount(CHANNEL_ID);
    
    if (currentCount !== data.liveSubs) {
      const difference = currentCount - data.liveSubs;
      console.log(`📊 [Fallback Sync] Subscriber count changed: ${data.liveSubs} → ${currentCount} (${difference > 0 ? '+' : ''}${difference})`);
      
      data.liveSubs = currentCount;
      data.lastUpdated = new Date();
      await data.save();
      
      await updatePinnedMessage();
    }
  } catch (error) {
    console.error('Error checking subscriber count:', error);
  }
}

// Start periodic fallback checking
let pollIntervalId;
function startPeriodicCheck() {
  // Clear existing interval if any
  if (pollIntervalId) {
    clearInterval(pollIntervalId);
  }
  
  const data = getBotData();
  const interval = data.pollInterval || POLL_INTERVAL;
  
  // Check periodically as fallback
  pollIntervalId = setInterval(checkSubscriberCount, interval);
  console.log(`✅ Started fallback sync checking every ${interval / 1000} seconds`);
}

// Handle chat_member updates (PRIMARY method for tracking joins/leaves)
bot.on('chat_member', async (update) => {
  try {
    // Verify it's our channel
    if (update.chat.id.toString() !== CHANNEL_ID.toString() && 
        (!update.chat.username || '@' + update.chat.username !== CHANNEL_ID)) {
      return;
    }
    
    const oldStatus = update.old_chat_member.status;
    const newStatus = update.new_chat_member.status;
    
    console.log(`👤 Chat member update: ${oldStatus} → ${newStatus}`);
    
    const data = await getBotData();
    let changed = false;
    
    // Member joined (was not a member, now is member)
    if (['left', 'kicked', 'restricted'].includes(oldStatus) && 
        ['member', 'administrator', 'creator'].includes(newStatus)) {
      data.liveSubs += 1;
      changed = true;
      console.log(`✅ Member joined! New count: ${data.liveSubs}`);
    }
    
    // Member left (was member, now left/kicked)
    if (['member', 'administrator', 'restricted'].includes(oldStatus) && 
        ['left', 'kicked'].includes(newStatus)) {
      data.liveSubs = Math.max(data.liveSubs - 1, 0);
      changed = true;
      console.log(`❌ Member left! New count: ${data.liveSubs}`);
    }
    
    if (changed) {
      data.lastUpdated = new Date();
      await data.save();
      await updatePinnedMessage();
    }
  } catch (error) {
    console.error('Error handling chat member update:', error);
  }
});

// Admin commands in DM
bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (ADMIN_IDS.includes(chatId)) {
    const data = await getBotData();
    bot.sendMessage(chatId, 
      '🤖 *Live Counter Bot - Admin Panel*\n\n' +
      'Commands:\n' +
      '/help - Show this command list\n' +
      '/setgoal [number] - Set subscriber goal\n' +
      '/autogoal [number] - Set auto-increment (0 to disable)\n' +
      '/announce [on/off] - Toggle milestone announcements\n' +
      '/pollinterval [seconds] - Set fallback sync interval\n' +
      '/stats - View current statistics\n' +
      '/sync - Force sync with actual subscriber count\n' +
      '/debug - Check bot setup and permissions\n' +
      '/reset - Reset and recreate pinned message\n\n' +
      `⚡ Real-time tracking via chat_member updates\n` +
      `⏱️ Fallback sync every ${(data.pollInterval || POLL_INTERVAL) / 1000}s`,
      { parse_mode: 'Markdown' }
    );
  } else {
    bot.sendMessage(chatId, 'This bot manages live subscriber counts for channels.');
  }
});

// Help command
bot.onText(/\/help/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  bot.sendMessage(chatId, 
    '🤖 *Live Counter Bot - Command List*\n\n' +
    '*Basic Commands:*\n' +
    '/help - Show this command list\n' +
    '/stats - View current statistics\n' +
    '/sync - Force sync with actual subscriber count\n' +
    '/debug - Check bot setup and permissions\n\n' +
    '*Configuration:*\n' +
    '/setgoal [number] - Set subscriber goal\n' +
    '  Example: `/setgoal 2000`\n\n' +
    '/autogoal [number] - Set auto-increment\n' +
    '  Example: `/autogoal 100` (adds 100 when goal reached)\n' +
    '  Use `/autogoal 0` to disable\n\n' +
    '/announce [on/off] - Toggle channel announcements\n' +
    '  Example: `/announce on`\n\n' +
    '/pollinterval [seconds] - Set fallback sync interval\n' +
    '  Example: `/pollinterval 300` (sync every 5 minutes)\n' +
    '  Minimum: 60 seconds, Default: 300 seconds\n\n' +
    '*Maintenance:*\n' +
    '/reset - Reset and recreate pinned message\n\n' +
    '⚡ *How it works:*\n' +
    '• Primary: Real-time chat_member updates (instant)\n' +
    '• Fallback: Periodic sync (catches missed updates)\n' +
    '• Best of both worlds for reliable tracking!',
    { parse_mode: 'Markdown' }
  );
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

// Set poll interval command
bot.onText(/\/pollinterval (\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  const seconds = parseInt(match[1]);
  
  if (seconds < 60) {
    return bot.sendMessage(chatId, '⚠️ Minimum interval is 60 seconds.');
  }
  
  try {
    const data = await getBotData();
    data.pollInterval = seconds * 1000;
    await data.save();
    
    // Restart polling with new interval
    startPeriodicCheck();
    
    bot.sendMessage(chatId, 
      `✅ Fallback sync interval set to ${seconds} seconds!\n\n` +
      `The bot will check for missed updates every ${seconds} seconds as a backup.`
    );
  } catch (error) {
    console.error('Error setting poll interval:', error);
    bot.sendMessage(chatId, '❌ Error setting poll interval.');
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
    
    const pollStatus = `⏱️ Fallback sync: ${(data.pollInterval || POLL_INTERVAL) / 1000}s`;
    
    bot.sendMessage(chatId,
      `📊 *Current Statistics*\n\n` +
      `👥 Live Subscribers: ${data.liveSubs}\n` +
      `🎯 Current Goal: ${data.goal}\n` +
      `📍 Previous Milestone: ${data.previousGoal}\n` +
      `⏳ Left to Goal: ${left}\n` +
      `📈 Milestone Progress: ${percentage}%\n\n` +
      `*Settings:*\n` +
      `${autoStatus}\n` +
      `${announceStatus}\n` +
      `${pollStatus}\n\n` +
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
    
    const oldCount = data.liveSubs;
    data.liveSubs = actualCount;
    data.lastUpdated = new Date();
    await data.save();
    
    await updatePinnedMessage();
    
    const diff = actualCount - oldCount;
    bot.sendMessage(chatId, 
      `✅ Synced!\n\n` +
      `Previous: ${oldCount}\n` +
      `Current: ${actualCount}\n` +
      `Difference: ${diff > 0 ? '+' : ''}${diff}`
    );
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
    data.lastMessageText = '';
    await data.save();
    
    await updatePinnedMessage();
    bot.sendMessage(chatId, '✅ Pinned message reset successfully!');
  } catch (error) {
    console.error('Error resetting message:', error);
    bot.sendMessage(chatId, '❌ Error resetting pinned message.');
  }
});

// Debug command to check bot permissions
bot.onText(/\/debug/, async (msg) => {
  const chatId = msg.chat.id;
  
  if (!ADMIN_IDS.includes(chatId)) {
    return bot.sendMessage(chatId, '⛔ You are not authorized to use this command.');
  }
  
  try {
    const chat = await bot.getChat(CHANNEL_ID);
    const me = await bot.getMe();
    const botMember = await bot.getChatMember(CHANNEL_ID, me.id);
    const currentCount = await bot.getChatMemberCount(CHANNEL_ID);
    const data = await getBotData();
    
    const debugInfo = 
      `🔍 *Debug Information*\n\n` +
      `*Channel Info:*\n` +
      `Title: ${chat.title || 'N/A'}\n` +
      `Type: ${chat.type}\n` +
      `Username: ${chat.username ? '@' + chat.username : 'N/A'}\n` +
      `ID: \`${chat.id}\`\n\n` +
      `*Bot Status:*\n` +
      `Bot Username: @${me.username}\n` +
      `Status: ${botMember.status}\n` +
      `Can Pin: ${botMember.can_pin_messages ? '✅' : '❌'}\n` +
      `Can Post: ${botMember.can_post_messages ? '✅' : '❌'}\n` +
      `Can Edit: ${botMember.can_edit_messages ? '✅' : '❌'}\n\n` +
      `*Subscriber Count:*\n` +
      `Actual: ${currentCount}\n` +
      `Stored: ${data.liveSubs}\n` +
      `Diff: ${currentCount - data.liveSubs}\n\n` +
      `*Tracking:*\n` +
      `chat_member: ✅ Enabled\n` +
      `Fallback: ${(data.pollInterval || POLL_INTERVAL) / 1000}s\n` +
      `Status: ${pollIntervalId ? '✅ Active' : '❌ Stopped'}\n\n` +
      `*Checklist:*\n` +
      `${botMember.status === 'administrator' ? '✅' : '❌'} Bot is admin\n` +
      `${botMember.can_pin_messages ? '✅' : '❌'} Can pin messages\n` +
      `${botMember.can_post_messages ? '✅' : '❌'} Can post messages\n` +
      `${Math.abs(currentCount - data.liveSubs) <= 5 ? '✅' : '⚠️'} Count synced\n\n` +
      `${Math.abs(currentCount - data.liveSubs) > 5 ? '💡 *Tip:* Use /sync to update' : ''}`;
    
    bot.sendMessage(chatId, debugInfo, { parse_mode: 'Markdown' });
  } catch (error) {
    console.error('Error getting debug info:', error);
    bot.sendMessage(chatId, 
      `❌ Error: ${error.message}\n\n` +
      `Make sure:\n` +
      `1. Bot is added to channel as admin\n` +
      `2. Bot has pin/post permissions\n` +
      `3. CHANNEL_ID is correct: \`${CHANNEL_ID}\``, 
      { parse_mode: 'Markdown' }
    );
  }
});

// Initialize on startup
(async () => {
  try {
    console.log('🤖 Bot starting...');
    const data = await getBotData();
    await updatePinnedMessage();
    
    // Start periodic fallback checking
    startPeriodicCheck();
    
    console.log('✅ Bot initialized successfully!');
    console.log('⚡ Primary: chat_member updates (real-time)');
    console.log(`⏱️ Fallback: Periodic sync every ${(data.pollInterval || POLL_INTERVAL) / 1000}s`);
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
