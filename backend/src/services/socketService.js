const jwt = require('jsonwebtoken');
const prisma = require('../config/database');
const notificationService = require('../services/notificationService');
const escrowService = require('../services/escrowService');
const { EscrowError } = require('../services/escrowService');

class SocketService {
  constructor(io) {
    this.io = io;
    this.connectedUsers = new Map(); // userId -> socket.id
    this.auctionRooms = new Map(); // produceId -> Set of user IDs
    this.setupSocketHandlers();
  }

  setupSocketHandlers() {
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token;
        if (!token) {
          return next(new Error('Authentication error: No token provided'));
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await prisma.user.findUnique({
          where: { id: decoded.userId },
          select: { id: true, email: true, name: true, role: true, isActive: true }
        });

        if (!user || !user.isActive) {
          return next(new Error('Authentication error: Invalid user'));
        }

        socket.userId = user.id;
        socket.user = user;
        next();
      } catch (error) {
        next(new Error('Authentication error: Invalid token'));
      }
    });

    this.io.on('connection', (socket) => {
      console.log(`🔌 User ${socket.user.name} (${socket.userId}) connected`);

      // Store user connection
      this.connectedUsers.set(socket.userId, socket.id);

      // Join user to their personal room for notifications
      socket.join(`user_${socket.userId}`);

      this.setupBiddingHandlers(socket);
      this.setupAuctionHandlers(socket);
      this.setupNotificationHandlers(socket);

      socket.on('disconnect', () => {
        console.log(`🔌 User ${socket.user.name} (${socket.userId}) disconnected`);
        this.connectedUsers.delete(socket.userId);

        // Remove from auction rooms
        this.auctionRooms.forEach((users, produceId) => {
          if (users.has(socket.userId)) {
            users.delete(socket.userId);

            // Notify others
            socket.to(`auction_${produceId}`).emit('user_left_auction', {
              userId: socket.userId,
              userName: socket.user.name,
              participantCount: users.size
            });

            // Check if room is empty and auction is active
            if (users.size === 0) {
              this.checkAndEndAuction(produceId);
            }
          }
        });
      });
    });
  }

  setupBiddingHandlers(socket) {
    // Join session room
    socket.on('join_session', async (data) => {
      try {
        const { sessionId } = data;

        // Validate session exists and is live
        const session = await prisma.auctionSession.findUnique({
          where: { id: sessionId },
          include: {
            apmc: { select: { name: true, location: true } },
            registrations: {
              where: { status: 'BOOKED' },
              include: { user: { select: { id: true, name: true, role: true } } }
            }
          }
        });

        if (!session) {
          socket.emit('error', { message: 'Session not found' });
          return;
        }

        if (session.status !== 'LIVE') {
          socket.emit('error', { message: 'Session is not currently live' });
          return;
        }

        // Join session room
        socket.join(`session_${sessionId}`);

        // Add user to session room tracking
        if (!this.auctionRooms.has(sessionId)) {
          this.auctionRooms.set(sessionId, new Set());
        }
        this.auctionRooms.get(sessionId).add(socket.userId);

        // Send current session state
        const sessionState = {
          session,
          participants: session.registrations,
          participantCount: this.auctionRooms.get(sessionId).size
        };

        socket.emit('session_joined', sessionState);

        // Notify other participants
        socket.to(`session_${sessionId}`).emit('user_joined_session', {
          userId: socket.userId,
          userName: socket.user.name,
          participantCount: this.auctionRooms.get(sessionId).size
        });

        console.log(`📺 User ${socket.user.name} joined session ${sessionId}`);

      } catch (error) {
        console.error('Join session error:', error);
        socket.emit('error', { message: 'Failed to join session' });
      }
    });

    // Leave session room
    socket.on('leave_session', (data) => {
      const { sessionId } = data;

      socket.leave(`session_${sessionId}`);

      if (this.auctionRooms.has(sessionId)) {
        this.auctionRooms.get(sessionId).delete(socket.userId);

        socket.to(`session_${sessionId}`).emit('user_left_session', {
          userId: socket.userId,
          userName: socket.user.name,
          participantCount: this.auctionRooms.get(sessionId).size
        });
      }
    });

    // Send chat message
    socket.on('send_message', async (data) => {
      try {
        const { sessionId, message, type = 'MESSAGE' } = data;

        // Validate session
        const session = await prisma.auctionSession.findUnique({
          where: { id: sessionId }
        });

        if (!session || session.status !== 'LIVE') {
          socket.emit('error', { message: 'Session not found or not live' });
          return;
        }

        // Save message
        const chatMessage = await prisma.chatMessage.create({
          data: {
            sessionId,
            userId: socket.userId,
            message,
            type
          },
          include: { user: { select: { id: true, name: true, role: true } } }
        });

        // Broadcast to session
        this.io.to(`session_${sessionId}`).emit('new_message', chatMessage);

      } catch (error) {
        console.error('Send message error:', error);
        socket.emit('error', { message: 'Failed to send message' });
      }
    });

    // Join auction room
    socket.on('join_auction', async (data) => {
      try {
        const { produceId } = data;

        // Validate produce exists and auction is live
        const produce = await prisma.produce.findUnique({
          where: { id: produceId },
          include: {
            farmer: { select: { id: true, name: true } },
            bids: {
              where: { status: 'ACTIVE' },
              include: { bidder: { select: { id: true, name: true } } },
              orderBy: { amount: 'desc' },
              take: 10
            }
          }
        });

        if (!produce) {
          socket.emit('error', { message: 'Auction not found' });
          return;
        }

        if (produce.status !== 'LIVE') {
          socket.emit('error', { message: 'Auction is not currently live' });
          return;
        }

        // Join auction room
        socket.join(`auction_${produceId}`);

        // Add user to auction room tracking
        if (!this.auctionRooms.has(produceId)) {
          this.auctionRooms.set(produceId, new Set());
        }
        this.auctionRooms.get(produceId).add(socket.userId);

        // Send current auction state
        const auctionState = {
          produce,
          currentBid: produce.bids[0] || null,
          participantCount: this.auctionRooms.get(produceId).size,
          recentBids: produce.bids.slice(0, 5)
        };

        socket.emit('auction_joined', auctionState);

        // Notify other participants
        socket.to(`auction_${produceId}`).emit('user_joined_auction', {
          userId: socket.userId,
          userName: socket.user.name,
          participantCount: this.auctionRooms.get(produceId).size
        });

        console.log(`📺 User ${socket.user.name} joined auction for ${produce.title}`);

      } catch (error) {
        console.error('Join auction error:', error);
        socket.emit('error', { message: 'Failed to join auction' });
      }
    });

    // Leave auction room
    socket.on('leave_auction', (data) => {
      const { produceId } = data;

      socket.leave(`auction_${produceId}`);

      if (this.auctionRooms.has(produceId)) {
        this.auctionRooms.get(produceId).delete(socket.userId);

        socket.to(`auction_${produceId}`).emit('user_left_auction', {
          userId: socket.userId,
          userName: socket.user.name,
          participantCount: this.auctionRooms.get(produceId).size
        });
      }
    });

    // Place bid
    socket.on('place_bid', async (data) => {
      try {
        const { produceId, amount, quantity } = data;

        const result = await escrowService.placeBidWithEscrow({
          bidderId: socket.userId,
          produceId,
          amount,
          quantity,
          enforceMinIncrement: true
        });

        const { bid: newBid, produce, refundedUsers, bidderWalletBalance } = result;

        // Broadcast new bid to all auction participants
        this.io.to(`auction_${produceId}`).emit('new_bid', {
          bid: newBid,
          currentBid: newBid.amount,
          bidderId: socket.userId,
          bidderName: socket.user.name,
          timestamp: new Date()
        });

        if (produce.sessionId) {
          this.io.to(`session_${produce.sessionId}`).emit('new_bid', {
            bid: newBid,
            currentBid: newBid.amount,
            bidderId: socket.userId,
            bidderName: socket.user.name,
            produceId,
            timestamp: new Date()
          });
        }

        // Send bid confirmation to bidder
        socket.emit('bid_placed', {
          bid: newBid,
          walletBalance: bidderWalletBalance,
          message: 'Bid placed and funds locked in escrow!'
        });

        // Push live wallet updates to bidder and any refunded outbid users
        await this.emitWalletUpdate(socket.userId, { reason: 'BID_LOCKED' });
        for (const refunded of refundedUsers) {
          if (refunded.userId !== socket.userId) {
            await this.emitWalletUpdate(refunded.userId, {
              reason: 'OUTBID_REFUND',
              amount: refunded.amount
            });
          }
        }

        // Send notification to outbid users
        await notificationService.sendBidUpdateNotification(newBid.id, newBid);

        console.log(`💰 New bid of ₹${newBid.amount} placed by ${socket.user.name} on ${produce.title}`);

      } catch (error) {
        if (error instanceof EscrowError) {
          socket.emit('bid_error', {
            message: error.message,
            ...error.details
          });
          return;
        }
        console.error('Place bid error:', error);
        socket.emit('bid_error', { message: 'Failed to place bid. Please try again.' });
      }
    });
  }

  setupAuctionHandlers(socket) {
    // Get auction updates
    socket.on('get_auction_updates', async (data) => {
      try {
        const { produceId } = data;

        const produce = await prisma.produce.findUnique({
          where: { id: produceId },
          include: {
            bids: {
              where: { status: 'ACTIVE' },
              include: { bidder: { select: { id: true, name: true } } },
              orderBy: { createdAt: 'desc' },
              take: 10
            }
          }
        });

        if (produce) {
          socket.emit('auction_updates', {
            currentBid: produce.currentBid,
            recentBids: produce.bids,
            participantCount: this.auctionRooms.get(produceId)?.size || 0
          });
        }

      } catch (error) {
        console.error('Get auction updates error:', error);
      }
    });
  }

  setupNotificationHandlers(socket) {
    // Get unread notification count
    socket.on('get_notification_count', async () => {
      try {
        const unreadCount = await prisma.notification.count({
          where: { userId: socket.userId, isRead: false }
        });

        socket.emit('notification_count', { unreadCount });
      } catch (error) {
        console.error('Get notification count error:', error);
      }
    });

    // Mark notifications as read
    socket.on('mark_notifications_read', async (data) => {
      try {
        const { notificationIds } = data;

        await prisma.notification.updateMany({
          where: {
            userId: socket.userId,
            id: { in: notificationIds }
          },
          data: { isRead: true }
        });

        socket.emit('notifications_marked_read', { notificationIds });
      } catch (error) {
        console.error('Mark notifications read error:', error);
      }
    });
  }

  // Broadcast auction start
  async broadcastAuctionStart(produceId) {
    try {
      const produce = await prisma.produce.findUnique({
        where: { id: produceId },
        include: {
          farmer: { select: { name: true } }
        }
      });

      if (produce) {
        this.io.emit('auction_started', {
          produce,
          message: `Auction started for ${produce.title} by ${produce.farmer.name}`
        });

        // Continuously update live marketplace viewers
        this.io.emit('marketplace_updated', {
          produceId,
          status: 'LIVE',
          inLiveAuction: true
        });

        console.log(`📺 Auction started for ${produce.title}`);
      }
    } catch (error) {
      console.error('Broadcast auction start error:', error);
    }
  }

  // Broadcast auction end
  async broadcastAuctionEnd(produceId) {
    try {
      const produce = await prisma.produce.findUnique({
        where: { id: produceId },
        include: {
          winningBid: {
            include: {
              bidder: { select: { id: true, name: true } }
            }
          }
        }
      });

      if (produce) {
        // Broadcast to auction room
        this.io.to(`auction_${produceId}`).emit('auction_ended', {
          produce,
          winningBid: produce.winningBid,
          message: produce.winningBid
            ? `Auction ended! Winner: ${produce.winningBid.bidder.name} with ₹${produce.winningBid.amount}`
            : 'Auction ended with no bids'
        });

        // Continuously update live marketplace viewers
        this.io.emit('marketplace_updated', {
          produceId,
          status: produce.status,
          isSold: produce.status === 'SOLD',
          inLiveAuction: false
        });

        // Send notification to winner
        if (produce.winningBid) {
          await notificationService.sendAuctionWonNotification(produce.winningBid.id);
        }

        console.log(`🏁 Auction ended for ${produce.title}`);
      }
    } catch (error) {
      console.error('Broadcast auction end error:', error);
    }
  }

  async broadcastSessionStart(sessionId) {
    try {
      const session = await prisma.auctionSession.findUnique({
        where: { id: sessionId },
        include: {
          apmc: { select: { name: true, location: true } },
          registrations: { select: { userId: true } }
        }
      });
      if (session) {
        const userIds = session.registrations.map(r => r.userId);
        userIds.forEach(uid => this.sendNotificationToUser(uid, {
          title: 'Session Started',
          body: `Bidding session for ${session.category} at ${session.apmc.name} has started`,
          type: 'AUCTION_START',
          data: JSON.stringify({ sessionId })
        }));
      }
    } catch (error) {
      console.error('Broadcast session start error:', error);
    }
  }

  async broadcastSessionEnd(sessionId) {
    try {
      const session = await prisma.auctionSession.findUnique({
        where: { id: sessionId },
        include: { registrations: { select: { userId: true } }, apmc: true }
      });
      if (session) {
        const userIds = session.registrations.map(r => r.userId);
        userIds.forEach(uid => this.sendNotificationToUser(uid, {
          title: 'Session Ended',
          body: `Bidding session at ${session.apmc.name} has ended`,
          type: 'AUCTION_END',
          data: JSON.stringify({ sessionId })
        }));
      }
    } catch (error) {
      console.error('Broadcast session end error:', error);
    }
  }

  // Emit live wallet & escrow summary to a specific user
  async emitWalletUpdate(userId, meta = {}) {
    try {
      if (!userId) return;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { role: true }
      });
      if (!user) return;
      const summary = await escrowService.getWalletSummary(userId, user.role);
      this.io.to(`user_${userId}`).emit('wallet_updated', {
        ...summary,
        ...meta,
        timestamp: new Date()
      });
    } catch (error) {
      console.error('Emit wallet update error:', error);
    }
  }

  // Send notification to specific user
  async sendNotificationToUser(userId, notification) {
    const userSocketId = this.connectedUsers.get(userId);
    if (userSocketId) {
      this.io.to(`user_${userId}`).emit('notification', notification);
    }
  }

  // Broadcast to all users
  broadcastToAll(event, data) {
    this.io.emit(event, data);
  }

  // Get connected users count
  getConnectedUsersCount() {
    return this.connectedUsers.size;
  }

  // Get auction participants
  getAuctionParticipants(produceId) {
    return this.auctionRooms.get(produceId)?.size || 0;
  }
  // Check and end auction if empty
  async checkAndEndAuction(produceId) {
    try {
      // Small delay to allow reconnection or race conditions
      setTimeout(async () => {
        const users = this.auctionRooms.get(produceId);
        if (users && users.size > 0) return; // Someone joined back

        await this.endAuction(produceId);
      }, 5000); // 5 second grace period
    } catch (error) {
      console.error('Check and end auction error:', error);
    }
  }

  // Force end auction (Manual or Auto)
  async endAuction(produceId) {
    try {
      const result = await escrowService.finalizeProduceAuction({
        produceId,
        targetFromStatuses: ['LIVE']
      });

      if (!result.alreadyFinalized) {
        console.log(`🛑 Ended auction ${result.produce?.title} (${result.sold ? 'SOLD' : 'COMPLETED'})`);

        if (result.highestBid) {
          await this.emitWalletUpdate(result.highestBid.bidderId, { reason: 'AUCTION_WON' });
          await this.emitWalletUpdate(result.produce.farmerId, { reason: 'AUCTION_SOLD' });
        }
        for (const refunded of result.refundedUsers) {
          await this.emitWalletUpdate(refunded.userId, { reason: 'AUCTION_REFUND', amount: refunded.amount });
        }

        await this.broadcastAuctionEnd(produceId);
      }
    } catch (error) {
      console.error('End auction error:', error);
    }
  }
  // API-based presence tracking
  enterAuction(produceId, userId) {
    if (!this.auctionRooms.has(produceId)) {
      this.auctionRooms.set(produceId, new Set());
    }
    this.auctionRooms.get(produceId).add(userId);
    console.log(`👤 API User ${userId} active in auction ${produceId}`);
  }

  leaveAuction(produceId, userId) {
    if (this.auctionRooms.has(produceId)) {
      const users = this.auctionRooms.get(produceId);
      users.delete(userId);
      console.log(`👤 API User ${userId} left auction ${produceId}. Remaining: ${users.size}`);

      if (users.size === 0) {
        this.checkAndEndAuction(produceId);
      }
    }
  }
}

module.exports = SocketService;