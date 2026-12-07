const express = require('express');
const router = express.Router();
const { authenticateToken, authorizeRoles } = require('../middleware/auth');
const prisma = require('../config/database');
const escrowService = require('../services/escrowService');
const { EscrowError } = escrowService;

const emitWalletUpdatesForResult = async (req, userIds = []) => {
  try {
    const socketService = req.app.get('socketService');
    if (!socketService || !socketService.emitWalletUpdate) return;
    const uniqueIds = [...new Set(userIds.filter(Boolean))];
    for (const uid of uniqueIds) {
      await socketService.emitWalletUpdate(uid);
    }
  } catch (err) {
    console.error('Wallet socket emit error:', err);
  }
};

const parseImages = (item) => {
  if (!item) return item;

  // Handle nested produce objects (e.g. in bids)
  if (item.produce) {
    parseImages(item.produce);
  }

  if (typeof item.images === 'string') {
    try {
      let parsed = JSON.parse(item.images);
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) {}
      }
      item.images = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
    } catch (e) {
      if (item.images.startsWith('http') || item.images.startsWith('data:') || item.images.startsWith('/')) {
        item.images = [item.images];
      } else {
        item.images = [];
      }
    }
  } else if (!item.images) {
    item.images = [];
  }
  return item;
};

// Get APMCs (for dropdown) - MOVED TO TOP
router.get('/apmcs', authenticateToken, async (req, res) => {
  try {
    const apmcs = await prisma.aPMC.findMany({
      where: { isActive: true },
      select: { id: true, name: true, location: true }
    });
    res.json(apmcs);
  } catch (error) {
    console.error('Get APMCs error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch APMCs' });
  }
});

// Get current user's (Farmer/Buyer) booking requests - MOVED TO TOP TO AVOID 404
router.get('/my-booking-requests', authenticateToken, authorizeRoles('FARMER', 'BUYER'), async (req, res) => {
  try {
    const requests = await prisma.bookingRequest.findMany({
      where: { userId: req.user.id },
      include: {
        session: { // Include session details to match frontend expectations if needed, or stick to apmc
          include: { apmc: { select: { name: true, location: true } } }
        },
        reviewer: { select: { name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(requests);
  } catch (error) {
    console.error('Get booking requests error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch booking requests' });
  }
});

// Get all sessions (Admin, Farmer, Buyer) - MOVED TO TOP
router.get('/sessions', authenticateToken, authorizeRoles('ADMIN', 'FARMER', 'BUYER'), async (req, res) => {
  try {
    const { status, apmcId, product } = req.query;
    const where = {};
    if (status) where.status = status;
    if (apmcId) where.apmcId = apmcId;

    const [sessions, wonAuctionLots] = await Promise.all([
      prisma.auctionSession.findMany({
        where: Object.keys(where).length > 0 ? where : undefined,
        include: {
          apmc: { select: { id: true, name: true, location: true } },
          registrations: { select: { id: true, role: true, status: true } },
          _count: { select: { registrations: true } }
        },
        orderBy: { startTime: 'desc' }
      }),
      prisma.produce.findMany({
        where: {
          winningBidId: { not: null },
          status: { in: ['SOLD', 'COMPLETED'] },
          apmcId: { not: null },
          winningBid: { is: { status: 'WON' } }
        },
        select: {
          id: true,
          title: true,
          category: true,
          quantity: true,
          unit: true,
          currentBid: true,
          apmcId: true,
          auctionEndTime: true,
          updatedAt: true,
          apmc: { select: { id: true, name: true, location: true } },
          winningBid: { select: { amount: true, createdAt: true } }
        },
        orderBy: { updatedAt: 'desc' },
        take: 500
      })
    ]);

    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const explicitProduct = product ? String(product).trim().toLowerCase() : '';

    const computeWonStats = (sessionCategory) => {
      const cat = String(sessionCategory || '').trim().toLowerCase();
      const filterKey = explicitProduct || cat;
      const isGeneric = !filterKey || ['general', 'all', 'mixed'].includes(filterKey);

      const matching = isGeneric
        ? wonAuctionLots
        : wonAuctionLots.filter((lot) => {
            const lotCat = (lot.category || '').toLowerCase();
            const lotTitle = (lot.title || '').toLowerCase();
            return lotCat === filterKey || lotTitle.includes(filterKey);
          });

      if (matching.length === 0) {
        return {
          hasWonAuctions: false,
          lastHighestBid: null,
          highestWonLot: null,
          avgPrice7d: null,
          wonAuctionsCount: 0,
          wonPricesByApmc: []
        };
      }

      let highestLot = null;
      let lastHighestBid = -Infinity;
      let sum7d = 0;
      let count7d = 0;
      const byApmc = new Map();

      for (const lot of matching) {
        const price = Number(lot.winningBid?.amount ?? lot.currentBid ?? 0);
        if (!Number.isFinite(price) || price <= 0) continue;

        const wonTime = new Date(lot.winningBid?.createdAt || lot.updatedAt || lot.auctionEndTime).getTime();

        if (price > lastHighestBid) {
          lastHighestBid = price;
          highestLot = {
            produceId: lot.id,
            title: lot.title,
            category: lot.category,
            amount: price,
            quantity: lot.quantity,
            unit: lot.unit || 'kg',
            apmcId: lot.apmcId,
            apmcName: lot.apmc?.name || 'APMC'
          };
        }

        if (wonTime >= sevenDaysAgo) {
          sum7d += price;
          count7d += 1;
        }

        const apmcKey = lot.apmcId;
        const existing = byApmc.get(apmcKey);
        if (!existing) {
          byApmc.set(apmcKey, {
            apmcId: lot.apmcId,
            apmcName: lot.apmc?.name || 'APMC',
            location: lot.apmc?.location || '',
            highestPrice: price,
            latestPrice: price,
            latestLotTitle: lot.title,
            latestQuantity: lot.quantity,
            latestUnit: lot.unit || 'kg',
            wonCount: 1
          });
        } else {
          existing.wonCount += 1;
          if (price > existing.highestPrice) {
            existing.highestPrice = price;
          }
        }
      }

      if (!highestLot) {
        return {
          hasWonAuctions: false,
          lastHighestBid: null,
          highestWonLot: null,
          avgPrice7d: null,
          wonAuctionsCount: 0,
          wonPricesByApmc: []
        };
      }

      return {
        hasWonAuctions: true,
        lastHighestBid,
        highestWonLot: highestLot,
        avgPrice7d: count7d > 0 ? Math.round(sum7d / count7d) : null,
        wonAuctionsCount: matching.length,
        wonPricesByApmc: Array.from(byApmc.values()).sort((a, b) => b.highestPrice - a.highestPrice)
      };
    };

    const sessionsWithCounts = sessions.map((session) => {
      const bookedRegs = (session.registrations || []).filter((r) => r.status !== 'CANCELLED');
      const farmerCount = bookedRegs.filter((r) => r.role === 'FARMER').length;
      const buyerCount = bookedRegs.filter((r) => r.role === 'BUYER').length;

      return {
        ...session,
        participants: session.registrations,
        participantCount: session._count?.registrations || session.registrations?.length || 0,
        farmerCount,
        buyerCount,
        wonStats: computeWonStats(session.category),
        // Computed fields for frontend display
        title: `${session.apmc?.name || 'APMC'} Auction Session`,
        description: `Auction session at ${session.apmc?.name || 'APMC'}`,
        dateTime: session.startTime,
        duration: Math.round((new Date(session.endTime) - new Date(session.startTime)) / 60000), // Duration in minutes
        maxParticipants: (session.capacityFarmers || 0) + (session.capacityBuyers || 0)
      };
    });

    res.json(sessionsWithCounts);
  } catch (error) {
    console.error('Get all sessions error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
});

// Get all booking requests (Admin) - MOVED TO TOP
router.get('/booking-requests', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const requests = await prisma.bookingRequest.findMany({
      include: {
        user: { select: { name: true, email: true } },
        session: {
          include: {
            apmc: { select: { name: true, location: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const finalRequests = requests.map(req => ({
      ...req,
      farmer: req.user,
      apmc: req.session?.apmc
    }));

    res.json(finalRequests);
  } catch (error) {
    console.error('Get all booking requests error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch booking requests' });
  }
});

// Admin: Create session
router.post('/sessions', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { title, apmcId, dateTime, duration, maxParticipants, description } = req.body;
    if (!title || !apmcId || !dateTime) {
      return res.status(400).json({ success: false, message: 'title, apmcId, dateTime are required' });
    }

    const startTime = new Date(dateTime);
    const endTime = new Date(startTime.getTime() + (duration || 60) * 60000); // Add duration in minutes

    const session = await prisma.auctionSession.create({
      data: {
        apmcId,
        category: 'GENERAL', // Default category
        startTime,
        endTime,
        capacityFarmers: parseInt(maxParticipants) || 50,
        capacityBuyers: 100,
        createdBy: req.user.id,
        status: 'SCHEDULED'
      },
      include: {
        apmc: { select: { id: true, name: true, location: true } }
      }
    });

    // Add title and description to response (stored in session metadata if needed)
    const response = {
      ...session,
      title,
      description,
      dateTime: startTime, // Frontend expects dateTime
      duration: duration || 60,
      maxParticipants: parseInt(maxParticipants) || 50
    };

    res.status(201).json({ success: true, data: response });
  } catch (error) {
    console.error('Create session error:', error);
    res.status(500).json({ success: false, message: 'Failed to create session' });
  }
});

// Admin: Update session
router.put('/sessions/:id', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { id } = req.params;
    const { startTime, endTime, status, capacityFarmers, capacityBuyers } = req.body;
    const session = await prisma.auctionSession.update({
      where: { id },
      data: {
        ...(startTime && { startTime: new Date(startTime) }),
        ...(endTime && { endTime: new Date(endTime) }),
        ...(status && { status }),
        ...(capacityFarmers && { capacityFarmers: parseInt(capacityFarmers) }),
        ...(capacityBuyers && { capacityBuyers: parseInt(capacityBuyers) })
      }
    });
    res.json({ success: true, data: session });
  } catch (error) {
    console.error('Update session error:', error);
    res.status(500).json({ success: false, message: 'Failed to update session' });
  }
});

// Admin: Dismiss/Cancel session
router.patch('/sessions/:id/dismiss', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { id } = req.params;

    // First, check if session exists and is in SCHEDULED status
    const existingSession = await prisma.auctionSession.findUnique({
      where: { id }
    });

    if (!existingSession) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    if (existingSession.status !== 'SCHEDULED' && existingSession.status !== 'LIVE') {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel session. Current status: ${existingSession.status}. Only SCHEDULED or LIVE sessions can be cancelled.`
      });
    }

    // Update session status to CANCELLED (or COMPLETED if it was LIVE)
    const newStatus = existingSession.status === 'LIVE' ? 'COMPLETED' : 'CANCELLED';
    const actionText = existingSession.status === 'LIVE' ? 'ended' : 'cancelled';

    const updatedSession = await prisma.auctionSession.update({
      where: { id },
      data: {
        status: newStatus,
        ...(existingSession.status === 'LIVE' ? { endTime: new Date() } : {})
      },
      include: {
        apmc: { select: { id: true, name: true, location: true } }
      }
    });

    // Finalize any LIVE produce or refund pending escrows in this session
    const affectedUserIds = [];
    if (existingSession.status === 'LIVE') {
      const liveProduces = await prisma.produce.findMany({
        where: { sessionId: id, status: 'LIVE' },
        select: { id: true }
      });
      for (const lp of liveProduces) {
        const resFin = await escrowService.finalizeProduceAuction({
          produceId: lp.id,
          targetFromStatuses: ['LIVE']
        });
        if (!resFin.alreadyFinalized) {
          if (resFin.highestBid) affectedUserIds.push(resFin.highestBid.bidderId, resFin.produce?.farmerId);
          resFin.refundedUsers.forEach((r) => affectedUserIds.push(r.userId));
        }
      }
    }
    const refunded = await escrowService.refundPendingEscrowsForSessions([id], 'Session cancelled refund');
    refunded.forEach((r) => affectedUserIds.push(r.userId));
    await emitWalletUpdatesForResult(req, affectedUserIds);

    // TODO: Notify participants about cancellation/end
    console.log(`📅 Session ${actionText}: ${id} by admin ${req.user.id}`);

    res.json({
      success: true,
      data: updatedSession,
      message: `Session ${actionText} successfully`
    });
  } catch (error) {
    console.error('Dismiss session error:', error);
    res.status(500).json({ success: false, message: 'Failed to cancel session' });
  }
});

// Public: List sessions by APMC and category/date
router.get('/sessions', authenticateToken, async (req, res) => {
  try {
    const { apmcId, category, from, to, status } = req.query;

    // Support comma-separated statuses, e.g. SCHEDULED,LIVE
    let statusFilter = undefined;
    if (status) {
      const statuses = String(status)
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      if (statuses.length === 1) {
        statusFilter = statuses[0];
      } else if (statuses.length > 1) {
        statusFilter = { in: statuses };
      }
    }

    // Default time filter: from now onward if no explicit range given
    const timeFilter = (from || to)
      ? { gte: from ? new Date(from) : undefined, lte: to ? new Date(to) : undefined }
      : { gte: new Date() };

    const where = {
      ...(apmcId && { apmcId }),
      ...(category && { category: String(category).toUpperCase() }),
      ...(statusFilter ? { status: statusFilter } : {}),
      startTime: timeFilter
    };
    const sessions = await prisma.auctionSession.findMany({
      where,
      include: {
        apmc: { select: { id: true, name: true, location: true } },
        _count: { select: { registrations: true, produce: true } }
      },
      orderBy: { startTime: 'asc' },
      take: 50
    });

    // Transform data to match frontend expectations
    const transformedSessions = sessions.map(session => ({
      id: session.id,
      title: `${session.apmc.name} Auction Session`,
      description: `Auction session at ${session.apmc.name}`,
      dateTime: session.startTime,
      duration: Math.round((new Date(session.endTime) - new Date(session.startTime)) / 60000), // Duration in minutes
      maxParticipants: session.capacityFarmers + session.capacityBuyers,
      status: session.status,
      apmc: session.apmc,
      // send participants as a number
      participants: session._count.registrations || 0
    }));

    res.json(transformedSessions);
  } catch (error) {
    console.error('List sessions error:', error);
    res.status(500).json({ success: false, message: 'Failed to list sessions' });
  }
});

// Booking: request spot (farmer/buyer) - requires admin approval
router.post('/sessions/:id/request', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body;
    const role = req.user.role; // FARMER or BUYER
    if (!['FARMER', 'BUYER'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Only farmers or buyers can request spots' });
    }
    const session = await prisma.auctionSession.findUnique({ where: { id } });
    if (!session) return res.status(404).json({ success: false, message: 'Session not found' });
    if (new Date(session.startTime) <= new Date()) {
      return res.status(400).json({ success: false, message: 'Cannot request after session start' });
    }

    const request = await prisma.bookingRequest.upsert({
      where: { sessionId_userId: { sessionId: id, userId: req.user.id } },
      update: { message, status: 'PENDING' },
      create: { sessionId: id, userId: req.user.id, role, message, status: 'PENDING' }
    });
    res.status(201).json({ success: true, data: request });
  } catch (error) {
    console.error('Request session error:', error);
    res.status(500).json({ success: false, message: 'Failed to request session' });
  }
});

// Get all APMCs (public endpoint)
router.get('/apmcs', async (req, res) => {
  try {
    console.log('Fetching APMCs...');
    // Try different model name casings
    let apmcs;
    try {
      apmcs = await prisma.aPMC.findMany({
        orderBy: { name: 'asc' }
      });
    } catch (caseError) {
      console.log('Trying alternative casing...');
      apmcs = await prisma.apmc.findMany({
        orderBy: { name: 'asc' }
      });
    }
    console.log('APMCs found:', apmcs.length);
    res.json(apmcs);
  } catch (error) {
    console.error('Get APMCs error:', error);
    console.error('Error details:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch APMCs', error: error.message });
  }
});

// Admin: List booking requests
router.get('/booking-requests', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { status, sessionId } = req.query;
    const where = {
      ...(status && { status }),
      ...(sessionId && { sessionId })
    };
    const requests = await prisma.bookingRequest.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, role: true } },
        session: {
          include: {
            apmc: { select: { name: true, location: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Transform data to match frontend expectations
    const transformedRequests = requests.map(request => ({
      id: request.id,
      farmer: {
        name: request.user.name,
        email: request.user.email
      },
      apmc: request.session?.apmc || { name: 'Unknown APMC' },
      productName: 'Mixed Produce', // Default as we don't have specific product in booking request
      grade: 'A',
      quantity: 100,
      requestedDate: request.createdAt,
      status: request.status
    }));

    res.json(transformedRequests);
  } catch (error) {
    console.error('List booking requests error:', error);
    res.status(500).json({ success: false, message: 'Failed to list booking requests' });
  }
});

// Admin: Approve/Reject booking request
router.patch('/booking-requests/:id', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status, message } = req.body; // APPROVED or REJECTED
    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Status must be APPROVED or REJECTED' });
    }

    const request = await prisma.bookingRequest.findUnique({
      where: { id },
      include: {
        session: {
          include: {
            apmc: true
          }
        },
        user: true
      }
    });
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });

    console.log('Processing booking request:', {
      id: request.id,
      status,
      sessionId: request.sessionId,
      userId: request.userId,
      role: request.role
    });

    // Update request
    const updatedRequest = await prisma.bookingRequest.update({
      where: { id },
      data: {
        status,
        reviewedBy: req.user.id,
        reviewedAt: new Date(),
        message: message || request.message
      }
    });

    // If approved, create spot registration
    if (status === 'APPROVED') {
      try {
        await prisma.spotRegistration.upsert({
          where: { sessionId_userId: { sessionId: request.sessionId, userId: request.userId } },
          update: { status: 'BOOKED' },
          create: {
            sessionId: request.sessionId,
            userId: request.userId,
            role: request.role,
            status: 'BOOKED'
          }
        });
        console.log('Spot registration created/updated successfully');
      } catch (spotError) {
        console.error('Error creating spot registration:', spotError);
        // Continue with notification even if spot registration fails
      }
    }

    // Send notification to user
    try {
      await prisma.notification.create({
        data: {
          userId: request.userId,
          title: `Booking Request ${status}`,
          body: `Your booking request for ${request.session?.apmc?.name || 'the session'} has been ${status.toLowerCase()}`,
          type: 'GENERAL'
        }
      });
      console.log('Notification sent successfully');
    } catch (notificationError) {
      console.error('Error sending notification:', notificationError);
      // Continue even if notification fails
    }

    res.json({ success: true, data: updatedRequest });
  } catch (error) {
    console.error('Update booking request error:', error);
    res.status(500).json({ success: false, message: 'Failed to update booking request' });
  }
});

// Farmer: Get own booking requests
router.get('/farmer/booking-requests', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    const { status } = req.query;
    const where = {
      userId: req.user.id,
      ...(status && { status })
    };

    const requests = await prisma.bookingRequest.findMany({
      where,
      include: {
        session: {
          include: {
            apmc: { select: { id: true, name: true, location: true } }
          }
        },
        reviewer: {
          select: { id: true, name: true, email: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json({
      success: true,
      data: requests.map(request => ({
        id: request.id,
        status: request.status,
        createdAt: request.createdAt,
        reviewedAt: request.reviewedAt,
        sessionId: request.sessionId,
        session: request.session ? {
          id: request.session.id,
          status: request.session.status,
          category: request.session.category,
          startTime: request.session.startTime,
          endTime: request.session.endTime,
          apmc: request.session.apmc
        } : null,
        apmc: request.session?.apmc || { name: 'Unknown APMC', location: 'Unknown Location' },
        reviewedBy: request.reviewer ? {
          id: request.reviewer.id,
          name: request.reviewer.name
        } : null
      }))
    });
  } catch (error) {
    console.error('Get farmer booking requests error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch booking requests' });
  }
});

// Bid history & analytics
router.get('/bid-history', authenticateToken, async (req, res) => {
  try {
    const { apmcId, product, range = '7days' } = req.query;

    if (!apmcId) {
      return res.status(400).json({ success: false, message: 'apmcId is required' });
    }

    const rangeDays = range === '90days' ? 90 : range === '30days' ? 30 : 7;
    const since = new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000);

    // Fetch completed/sold auctions for given APMC and optional product
    const sessions = await prisma.produce.findMany({
      where: {
        apmcId,
        status: { in: ['COMPLETED', 'SOLD'] },
        winningBidId: { not: null },
        auctionEndTime: { gte: since },
        ...(product && { category: product.toUpperCase() })
      },
      include: {
        winningBid: {
          include: { bidder: { select: { name: true } } }
        },
        farmer: { select: { name: true } },
        bids: true
      },
      orderBy: { auctionEndTime: 'desc' },
      take: 50
    });

    const history = sessions.map((s) => {
      const prices = s.bids.map(b => b.amount);
      const highest = prices.length ? Math.max(...prices) : s.basePrice;
      const lowest = prices.length ? Math.min(...prices) : s.basePrice;
      const avg = prices.length ? Math.round((prices.reduce((a, b) => a + b, 0) / prices.length)) : s.basePrice;
      return {
        id: s.id,
        date: s.auctionEndTime,
        product: s.title,
        highestBid: highest,
        lowestBid: lowest,
        avgBid: avg,
        totalBids: s.bids.length,
        winningFarmer: s.farmer.name,
        winningBuyer: s.winningBid?.bidder?.name || null,
        quantity: s.quantity,
        quality: s.grade || 'STANDARD'
      };
    });

    // Basic analytics
    const totalVolume = sessions.reduce((sum, s) => sum + s.quantity, 0);
    const avgBidsPerSession = sessions.length ? Math.round(sessions.reduce((sum, s) => sum + s.bids.length, 0) / sessions.length) : 0;
    const avgPriceIncrease = 0; // placeholder without baseline data

    return res.json({
      success: true,
      data: { history, analytics: { totalVolume, avgBidsPerSession, avgPriceIncrease } }
    });

  } catch (error) {
    console.error('Get bid history error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch bid history' });
  }
});

// Chat endpoints
router.get('/sessions/:id/chat', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const messages = await prisma.chatMessage.findMany({
      where: { sessionId: id },
      include: { user: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: 'asc' },
      take: 100
    });
    res.json({ success: true, data: messages });
  } catch (error) {
    console.error('Get chat messages error:', error);
    res.status(500).json({ success: false, message: 'Failed to get chat messages' });
  }
});

// Get single session details
router.get('/sessions/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const session = await prisma.auctionSession.findUnique({
      where: { id },
      include: {
        apmc: { select: { id: true, name: true, location: true } },
        _count: { select: { registrations: true, produce: true } }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    // Get starting price from active or next upcoming produce
    const activeProduce = await prisma.produce.findFirst({
      where: {
        sessionId: id,
        status: { in: ['LIVE', 'UPCOMING'] }
      },
      orderBy: [
        { status: 'asc' }, // LIVE before UPCOMING
        { auctionStartTime: 'asc' }
      ]
    });

    // Transform data to match frontend expectations
    const transformedSession = {
      id: session.id,
      title: `${session.apmc.name} Auction Session`,
      description: `Auction session at ${session.apmc.name}`,
      dateTime: session.startTime,
      duration: Math.round((new Date(session.endTime) - new Date(session.startTime)) / 60000), // Duration in minutes
      maxParticipants: session.capacityFarmers + session.capacityBuyers,
      status: session.status,
      apmc: session.apmc,
      participants: session._count.registrations || 0,
      startingPrice: activeProduce ? (activeProduce.currentBid || activeProduce.basePrice) : 0
    };

    res.json(transformedSession);
  } catch (error) {
    console.error('Get session details error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch session details' });
  }
});

// Get session with farmer queue & active turn details
router.get('/sessions/:id/queue', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const session = await prisma.auctionSession.findUnique({
      where: { id },
      include: {
        apmc: { select: { id: true, name: true, location: true } }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    // Get all produces in this session ordered by registration/creation time
    let produces = await prisma.produce.findMany({
      where: { sessionId: id },
      include: {
        farmer: { select: { id: true, name: true, email: true, phone: true } },
        bids: {
          where: { status: 'ACTIVE' },
          include: { bidder: { select: { id: true, name: true, role: true } } },
          orderBy: { amount: 'desc' }
        },
        winningBid: {
          include: { bidder: { select: { id: true, name: true } } }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    const now = new Date();

    // Check if session is LIVE or SCHEDULED
    let activeProduce = produces.find(p => p.status === 'LIVE');

    // If session is LIVE and no produce is currently LIVE, activate first UPCOMING produce
    if (!activeProduce && session.status === 'LIVE') {
      const firstUpcoming = produces.find(p => p.status === 'UPCOMING');
      if (firstUpcoming) {
        activeProduce = await prisma.produce.update({
          where: { id: firstUpcoming.id },
          data: {
            status: 'LIVE',
            auctionStartTime: now,
            auctionEndTime: new Date(now.getTime() + 5 * 60 * 1000) // 5 minutes turn
          },
          include: {
            farmer: { select: { id: true, name: true, email: true, phone: true } },
            bids: {
              where: { status: 'ACTIVE' },
              include: { bidder: { select: { id: true, name: true, role: true } } },
              orderBy: { amount: 'desc' }
            },
            winningBid: {
              include: { bidder: { select: { id: true, name: true } } }
            }
          }
        });

        // Update in memory list
        const idx = produces.findIndex(p => p.id === firstUpcoming.id);
        if (idx !== -1) produces[idx] = activeProduce;
      }
    }

    // If activeProduce exists, check if its 5-minute turn expired
    if (activeProduce && activeProduce.auctionEndTime && now > new Date(activeProduce.auctionEndTime) && session.status === 'LIVE') {
      console.log(`⏰ Farmer lot ${activeProduce.id} turn timer expired. Finalizing & auto-advancing...`);
      const finalized = await escrowService.finalizeProduceAuction({
        produceId: activeProduce.id,
        targetFromStatuses: ['LIVE']
      });

      if (!finalized.alreadyFinalized) {
        const affected = [];
        if (finalized.highestBid) affected.push(finalized.highestBid.bidderId, finalized.produce?.farmerId);
        finalized.refundedUsers.forEach((r) => affected.push(r.userId));
        await emitWalletUpdatesForResult(req, affected);
      }

      const expiredIdx = produces.findIndex(p => p.id === activeProduce.id);
      if (expiredIdx !== -1 && finalized.produce) {
        produces[expiredIdx] = { ...produces[expiredIdx], ...finalized.produce };
      }

      // Find next upcoming produce
      const nextUpcoming = produces.find(p => p.id !== activeProduce.id && p.status === 'UPCOMING');
      if (nextUpcoming) {
        activeProduce = await prisma.produce.update({
          where: { id: nextUpcoming.id },
          data: {
            status: 'LIVE',
            auctionStartTime: now,
            auctionEndTime: new Date(now.getTime() + 5 * 60 * 1000) // 5 minutes
          },
          include: {
            farmer: { select: { id: true, name: true, email: true, phone: true } },
            bids: {
              where: { status: 'ACTIVE' },
              include: { bidder: { select: { id: true, name: true, role: true } } },
              orderBy: { amount: 'desc' }
            },
            winningBid: {
              include: { bidder: { select: { id: true, name: true } } }
            }
          }
        });
        const nIdx = produces.findIndex(p => p.id === nextUpcoming.id);
        if (nIdx !== -1) produces[nIdx] = activeProduce;
      } else {
        activeProduce = null;
        // All lots finished - mark session completed
        await prisma.auctionSession.update({
          where: { id: session.id },
          data: { status: 'COMPLETED' }
        });
        session.status = 'COMPLETED';
      }
    }

    const parsedProduces = produces.map(parseImages);
    const parsedActiveProduce = activeProduce ? parseImages(activeProduce) : null;
    
    let currentTurnIndex = 0;
    if (parsedActiveProduce) {
      currentTurnIndex = parsedProduces.findIndex(p => p.id === parsedActiveProduce.id) + 1;
    } else {
      currentTurnIndex = parsedProduces.length;
    }

    const timeRemainingMs = parsedActiveProduce?.auctionEndTime 
      ? Math.max(0, new Date(parsedActiveProduce.auctionEndTime) - now) 
      : 0;

    res.json({
      success: true,
      data: {
        session,
        activeProduce: parsedActiveProduce,
        queue: parsedProduces,
        currentTurnIndex,
        totalTurns: parsedProduces.length,
        timeRemainingMs,
        turnDurationSeconds: 300 // 5 mins
      }
    });
  } catch (error) {
    console.error('Get session queue error:', error);
    res.status(500).json({ success: false, message: 'Failed to get session queue' });
  }
});

// Farmer accepts highest bid & exits lot -> moves to next farmer in queue
router.post('/sessions/:id/accept-turn', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date();

    const activeProduce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'LIVE' },
      include: {
        farmer: { select: { id: true, name: true } }
      }
    });

    if (!activeProduce) {
      return res.status(400).json({ success: false, message: 'No active farmer lot currently live' });
    }

    // Only the farmer of this produce (or Admin) can accept
    if (activeProduce.farmerId !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Only the lot farmer can accept the highest bid' });
    }

    const finalized = await escrowService.finalizeProduceAuction({
      produceId: activeProduce.id,
      forceUnsold: false,
      targetFromStatuses: ['LIVE']
    });

    if (finalized.alreadyFinalized) {
      return res.status(409).json({ success: false, message: 'This lot has already been finalized' });
    }

    const highestBid = finalized.highestBid;

    // Emit live wallet updates (buyer escrow ACCEPTED, farmer expected escrow, any losing refunds)
    const affectedUsers = [];
    if (highestBid) affectedUsers.push(highestBid.bidderId, activeProduce.farmerId);
    finalized.refundedUsers.forEach((r) => affectedUsers.push(r.userId));
    await emitWalletUpdatesForResult(req, affectedUsers);

    // Find next upcoming produce in session
    const nextProduce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'UPCOMING' },
      orderBy: { createdAt: 'asc' },
      include: { farmer: { select: { id: true, name: true } } }
    });

    let nextActive = null;
    let announcementMessage = '';

    if (nextProduce) {
      nextActive = await prisma.produce.update({
        where: { id: nextProduce.id },
        data: {
          status: 'LIVE',
          auctionStartTime: now,
          auctionEndTime: new Date(now.getTime() + 5 * 60 * 1000) // 5 minutes
        },
        include: {
          farmer: { select: { id: true, name: true } },
          bids: true
        }
      });

      announcementMessage = `Farmer ${activeProduce.farmer.name} accepted bid of ₹${highestBid ? highestBid.amount : activeProduce.basePrice} and exited! Now Farmer ${nextProduce.farmer.name}'s turn for ${nextProduce.title} (5 mins remaining).`;
    } else {
      // Session finished
      await prisma.auctionSession.update({
        where: { id },
        data: { status: 'COMPLETED' }
      });
      announcementMessage = `Farmer ${activeProduce.farmer.name} accepted bid of ₹${highestBid ? highestBid.amount : activeProduce.basePrice} and exited! All farmer lots in this session have concluded.`;
    }

    // Record system chat announcement
    try {
      await prisma.chatMessage.create({
        data: {
          sessionId: id,
          userId: req.user.id,
          message: announcementMessage,
          type: 'ANNOUNCEMENT'
        }
      });
    } catch (msgErr) {
      console.error('Chat message log error:', msgErr);
    }

    // Broadcast socket events for real-time UI updates
    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.io) {
        socketService.io.to(`session_${id}`).emit('turn_accepted', {
          completedProduceId: activeProduce.id,
          farmerName: activeProduce.farmer.name,
          bidAmount: highestBid ? highestBid.amount : null,
          nextFarmerName: nextProduce?.farmer?.name || null,
          message: announcementMessage,
          sessionCompleted: !nextProduce
        });
        socketService.io.to(`session_${id}`).emit('new_message', {
          type: 'ANNOUNCEMENT',
          message: announcementMessage,
          createdAt: new Date()
        });
        if (!nextProduce) {
          socketService.io.to(`session_${id}`).emit('session_completed', { sessionId: id });
        }
      }
    } catch (socketErr) {
      console.error('Socket broadcast error:', socketErr);
    }

    res.json({
      success: true,
      message: announcementMessage,
      data: {
        completedProduceId: activeProduce.id,
        nextActiveProduce: nextActive ? parseImages(nextActive) : null,
        sessionCompleted: !nextProduce
      }
    });

  } catch (error) {
    console.error('Accept turn error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: 'Failed to accept turn: ' + error.message });
  }
});

// Farmer explicitly passes turn WITHOUT selling -> refunds any pending escrow bids & advances queue
router.post('/sessions/:id/pass-turn', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date();

    const activeProduce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'LIVE' },
      include: { farmer: { select: { id: true, name: true } } }
    });

    if (!activeProduce) {
      return res.status(400).json({ success: false, message: 'No active farmer lot currently live' });
    }

    if (activeProduce.farmerId !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Only the lot farmer can pass their turn' });
    }

    const finalized = await escrowService.finalizeProduceAuction({
      produceId: activeProduce.id,
      forceUnsold: true,
      targetFromStatuses: ['LIVE']
    });

    if (finalized.alreadyFinalized) {
      return res.status(409).json({ success: false, message: 'This lot has already been finalized' });
    }

    await emitWalletUpdatesForResult(
      req,
      finalized.refundedUsers.map((r) => r.userId)
    );

    const nextProduce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'UPCOMING' },
      orderBy: { createdAt: 'asc' },
      include: { farmer: { select: { id: true, name: true } } }
    });

    let nextActive = null;
    let announcementMessage = '';

    if (nextProduce) {
      nextActive = await prisma.produce.update({
        where: { id: nextProduce.id },
        data: {
          status: 'LIVE',
          auctionStartTime: now,
          auctionEndTime: new Date(now.getTime() + 5 * 60 * 1000)
        },
        include: {
          farmer: { select: { id: true, name: true } },
          bids: true
        }
      });
      announcementMessage = `Farmer ${activeProduce.farmer.name} passed without selling (all escrowed bids refunded). Now Farmer ${nextProduce.farmer.name}'s turn for ${nextProduce.title} (5 mins remaining).`;
    } else {
      await prisma.auctionSession.update({
        where: { id },
        data: { status: 'COMPLETED' }
      });
      announcementMessage = `Farmer ${activeProduce.farmer.name} passed without selling (all escrowed bids refunded). All farmer lots in this session have concluded.`;
    }

    try {
      await prisma.chatMessage.create({
        data: {
          sessionId: id,
          userId: req.user.id,
          message: announcementMessage,
          type: 'ANNOUNCEMENT'
        }
      });
    } catch (msgErr) {
      console.error('Chat message log error:', msgErr);
    }

    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.io) {
        socketService.io.to(`session_${id}`).emit('turn_changed', {
          completedProduceId: activeProduce.id,
          farmerName: activeProduce.farmer.name,
          nextFarmerName: nextProduce?.farmer?.name || null,
          message: announcementMessage,
          sessionCompleted: !nextProduce
        });
        socketService.io.to(`session_${id}`).emit('new_message', {
          type: 'ANNOUNCEMENT',
          message: announcementMessage,
          createdAt: new Date()
        });
        if (!nextProduce) {
          socketService.io.to(`session_${id}`).emit('session_completed', { sessionId: id });
        }
      }
    } catch (socketErr) {
      console.error('Socket broadcast error:', socketErr);
    }

    res.json({
      success: true,
      message: announcementMessage,
      data: {
        completedProduceId: activeProduce.id,
        nextActiveProduce: nextActive ? parseImages(nextActive) : null,
        sessionCompleted: !nextProduce
      }
    });
  } catch (error) {
    console.error('Pass turn error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: 'Failed to pass turn: ' + error.message });
  }
});

// Farmer timeout -> awards to highest bidder if bids exist (accepts escrow) or refunds/completes, then moves to next farmer
router.post('/sessions/:id/timeout-turn', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date();

    const activeProduce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'LIVE' },
      include: {
        farmer: { select: { id: true, name: true } }
      }
    });

    if (!activeProduce) {
      return res.json({ success: true, alreadyHandled: true, message: 'Turn already advanced' });
    }

    const finalized = await escrowService.finalizeProduceAuction({
      produceId: activeProduce.id,
      forceUnsold: Boolean(req.body?.passWithoutSelling),
      targetFromStatuses: ['LIVE']
    });

    if (finalized.alreadyFinalized) {
      return res.json({ success: true, alreadyHandled: true, message: 'Turn already advanced' });
    }

    const highestBid = finalized.highestBid;

    const affectedUsers = [];
    if (highestBid) affectedUsers.push(highestBid.bidderId, activeProduce.farmerId);
    finalized.refundedUsers.forEach((r) => affectedUsers.push(r.userId));
    await emitWalletUpdatesForResult(req, affectedUsers);

    // Find next upcoming produce
    const nextProduce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'UPCOMING' },
      orderBy: { createdAt: 'asc' },
      include: { farmer: { select: { id: true, name: true } } }
    });

    let nextActive = null;
    let announcementMessage = '';

    if (nextProduce) {
      nextActive = await prisma.produce.update({
        where: { id: nextProduce.id },
        data: {
          status: 'LIVE',
          auctionStartTime: now,
          auctionEndTime: new Date(now.getTime() + 5 * 60 * 1000)
        },
        include: {
          farmer: { select: { id: true, name: true } },
          bids: true
        }
      });

      if (highestBid) {
        announcementMessage = `Timer ended for Farmer ${activeProduce.farmer.name}'s ${activeProduce.title}. Sold to ${highestBid.bidder?.name || 'highest bidder'} for ₹${highestBid.amount}! Now Farmer ${nextProduce.farmer.name}'s turn (5 mins).`;
      } else {
        announcementMessage = `Farmer ${activeProduce.farmer.name}'s turn ended without selling. Now Farmer ${nextProduce.farmer.name}'s turn for ${nextProduce.title} (5 mins remaining).`;
      }
    } else {
      await prisma.auctionSession.update({
        where: { id },
        data: { status: 'COMPLETED' }
      });
      if (highestBid) {
        announcementMessage = `Timer ended for Farmer ${activeProduce.farmer.name}'s ${activeProduce.title}. Sold to ${highestBid.bidder?.name || 'highest bidder'} for ₹${highestBid.amount}! All farmer lots in this session have concluded.`;
      } else {
        announcementMessage = `Farmer ${activeProduce.farmer.name}'s turn ended without selling. All farmer lots in this session have concluded.`;
      }
    }

    // Record system chat announcement
    try {
      await prisma.chatMessage.create({
        data: {
          sessionId: id,
          userId: req.user.id,
          message: announcementMessage,
          type: 'ANNOUNCEMENT'
        }
      });
    } catch (msgErr) {
      console.error('Chat message log error:', msgErr);
    }

    // Broadcast socket events for real-time UI updates
    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.io) {
        socketService.io.to(`session_${id}`).emit('turn_timeout', {
          completedProduceId: activeProduce.id,
          farmerName: activeProduce.farmer.name,
          nextFarmerName: nextProduce?.farmer?.name || null,
          message: announcementMessage,
          sessionCompleted: !nextProduce
        });
        socketService.io.to(`session_${id}`).emit('new_message', {
          type: 'ANNOUNCEMENT',
          message: announcementMessage,
          createdAt: new Date()
        });
        if (!nextProduce) {
          socketService.io.to(`session_${id}`).emit('session_completed', { sessionId: id });
        }
      }
    } catch (socketErr) {
      console.error('Socket broadcast error:', socketErr);
    }

    res.json({
      success: true,
      message: announcementMessage,
      data: {
        completedProduceId: activeProduce.id,
        nextActiveProduce: nextActive ? parseImages(nextActive) : null,
        sessionCompleted: !nextProduce
      }
    });

  } catch (error) {
    console.error('Timeout turn error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: 'Failed to timeout turn: ' + error.message });
  }
});

// Session participant presence endpoints
router.post('/sessions/:id/enter', authenticateToken, async (req, res) => {
  res.json({ success: true, message: 'Entered session room' });
});

router.post('/sessions/:id/exit', authenticateToken, async (req, res) => {
  res.json({ success: true, message: 'Exited session room' });
});

router.post('/sessions/:id/end', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const liveProduces = await prisma.produce.findMany({
      where: { sessionId: id, status: 'LIVE' },
      select: { id: true }
    });

    const affectedUsers = [];
    for (const lp of liveProduces) {
      const finalized = await escrowService.finalizeProduceAuction({
        produceId: lp.id,
        targetFromStatuses: ['LIVE']
      });
      if (!finalized.alreadyFinalized) {
        if (finalized.highestBid) affectedUsers.push(finalized.highestBid.bidderId, finalized.produce?.farmerId);
        finalized.refundedUsers.forEach((r) => affectedUsers.push(r.userId));
      }
    }

    await prisma.auctionSession.update({
      where: { id },
      data: { status: 'COMPLETED', endTime: new Date() }
    });

    const extraRefunds = await escrowService.refundPendingEscrowsForSessions([id], 'Session ended refund');
    extraRefunds.forEach((r) => affectedUsers.push(r.userId));
    await emitWalletUpdatesForResult(req, affectedUsers);

    const socketService = req.app.get('socketService');
    if (socketService && socketService.io) {
      socketService.io.to(`session_${id}`).emit('session_completed', { sessionId: id });
    }

    res.json({ success: true, message: 'Session ended successfully' });
  } catch (error) {
    console.error('End session error:', error);
    res.status(500).json({ success: false, message: 'Failed to end session' });
  }
});

// Escrow: Accept/Reject bid
router.post('/escrow/:bidId/accept', authenticateToken, async (req, res) => {
  try {
    const { bidId } = req.params;
    const { accept } = req.body; // true/false

    const result = await escrowService.acceptOrRejectEscrow({
      bidId,
      farmerId: req.user.id,
      accept: Boolean(accept)
    });

    const affectedUsers = [result.bid?.bidderId, req.user.id];
    (result.refundedUsers || []).forEach((r) => affectedUsers.push(r.userId));
    await emitWalletUpdatesForResult(req, affectedUsers);

    res.json({
      success: true,
      message: `Bid ${accept ? 'accepted' : 'rejected'}`,
      data: result
    });
  } catch (error) {
    if (error instanceof EscrowError) {
      return res.status(error.statusCode).json({ success: false, message: error.message, ...error.details });
    }
    console.error('Escrow accept/reject error:', error);
    res.status(500).json({ success: false, message: 'Failed to process escrow' });
  }
});

// Get all live auctions
router.get('/live', async (req, res) => {
  try {
    const { page = 1, limit = 10, category, search } = req.query;
    const skip = (page - 1) * limit;

    const where = {
      status: 'LIVE',
      auctionEndTime: { gt: new Date() },
      ...(category && { category }),
      ...(search && {
        OR: [
          { title: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } }
        ]
      })
    };

    const auctions = await prisma.produce.findMany({
      where,
      include: {
        farmer: { select: { id: true, name: true } },
        apmc: { select: { name: true, location: true } },
        bids: {
          where: { status: 'ACTIVE' },
          orderBy: { amount: 'desc' },
          take: 1,
          include: { bidder: { select: { name: true } } }
        },
        _count: { select: { bids: true } }
      },
      orderBy: { auctionEndTime: 'asc' },
      skip,
      take: parseInt(limit)
    });

    const total = await prisma.produce.count({ where });

    res.json({
      success: true,
      data: auctions.map(parseImages),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Get live auctions error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch live auctions'
    });
  }
});

// Get upcoming auctions
router.get('/upcoming', async (req, res) => {
  try {
    const { page = 1, limit = 10 } = req.query;
    const skip = (page - 1) * limit;

    const auctions = await prisma.produce.findMany({
      where: {
        status: 'UPCOMING',
        auctionStartTime: { gt: new Date() }
      },
      include: {
        farmer: { select: { id: true, name: true } },
        apmc: { select: { name: true, location: true } }
      },
      orderBy: { auctionStartTime: 'asc' },
      skip,
      take: parseInt(limit)
    });

    const total = await prisma.produce.count({
      where: {
        status: 'UPCOMING',
        auctionStartTime: { gt: new Date() }
      }
    });

    res.json({
      success: true,
      data: auctions.map(parseImages),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Get upcoming auctions error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch upcoming auctions'
    });
  }
});

// Get auction details
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const auction = await prisma.produce.findUnique({
      where: { id },
      include: {
        farmer: { select: { id: true, name: true, profileImage: true } },
        apmc: { select: { name: true, location: true } },
        bids: {
          where: { status: { in: ['ACTIVE', 'WON'] } },
          include: { bidder: { select: { id: true, name: true } } },
          orderBy: { amount: 'desc' },
          take: 10
        },
        winningBid: {
          include: { bidder: { select: { name: true } } }
        },
        _count: { select: { bids: true } }
      }
    });

    if (!auction) {
      return res.status(404).json({
        success: false,
        message: 'Auction not found'
      });
    }

    res.json({
      success: true,
      data: parseImages(auction)
    });
  } catch (error) {
    console.error('Get auction details error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch auction details'
    });
  }
});

// Place bid (handled via Socket.IO, but keep REST endpoint for backup — now with full escrow lock & refund)
router.post('/:id/bid', authenticateToken, async (req, res) => {
  try {
    const { id: produceId } = req.params;
    const { amount, quantity } = req.body;

    const result = await escrowService.placeBidWithEscrow({
      bidderId: req.user.id,
      produceId,
      amount,
      quantity
    });

    const affectedUsers = [req.user.id, ...result.refundedUsers.map((r) => r.userId)];
    await emitWalletUpdatesForResult(req, affectedUsers);

    // Broadcast new bid via socket if available
    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.io) {
        socketService.io.to(`auction_${produceId}`).emit('new_bid', {
          bid: result.bid,
          currentBid: result.bid.amount,
          bidderId: req.user.id,
          bidderName: result.bid.bidder?.name,
          timestamp: new Date()
        });
      }
    } catch (socketErr) {
      console.error('Socket broadcast error:', socketErr);
    }

    res.json({
      success: true,
      message: 'Bid placed and funds locked in escrow successfully',
      data: result.bid,
      walletBalance: result.bidderWalletBalance
    });

  } catch (error) {
    if (error instanceof EscrowError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        ...error.details
      });
    }
    console.error('Place bid error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to place bid'
    });
  }
});

// Get user's bids
router.get('/user/bids', authenticateToken, async (req, res) => {
  try {
    const { page = 1, limit = 10, status } = req.query;
    const skip = (page - 1) * limit;

    const where = {
      bidderId: req.user.id,
      ...(status && { status })
    };

    const bids = await prisma.bid.findMany({
      where,
      include: {
        produce: {
          select: {
            id: true,
            title: true,
            images: true,
            auctionEndTime: true,
            status: true
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    });

    const total = await prisma.bid.count({ where });

    res.json({
      success: true,
      data: bids.map(bid => {
        if (bid.produce) parseImages(bid.produce);
        return bid;
      }),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Get user bids error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch user bids'
    });
  }
});

// Get single produce/auction details
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const produce = await prisma.produce.findUnique({
      where: { id },
      include: {
        farmer: {
          select: {
            id: true,
            name: true,
            role: true,
            location: true,
            createdAt: true
          }
        },
        apmc: {
          select: {
            id: true,
            name: true,
            location: true
          }
        },
        winningBid: {
          include: {
            bidder: {
              select: {
                id: true,
                name: true,
                role: true
              }
            }
          }
        },
        bids: {
          orderBy: { amount: 'desc' },
          include: {
            bidder: {
              select: {
                id: true,
                name: true
              }
            }
          }
        },
        session: {
          select: {
            id: true,
            title: true,
            status: true,
            startTime: true,
            endTime: true
          }
        }
      }
    });

    if (!produce) {
      return res.status(404).json({
        success: false,
        message: 'Produce not found'
      });
    }

    parseImages(produce);

    res.json({
      success: true,
      data: produce
    });
  } catch (error) {
    console.error('Get produce details error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch produce details'
    });
  }
});

// Delete produce (farmers only) - can only delete UPCOMING or unsold COMPLETED/CANCELLED produce
router.delete('/:id', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    const { id } = req.params;

    const produce = await prisma.produce.findUnique({
      where: { id },
      include: { winningBid: true }
    });

    if (!produce) {
      return res.status(404).json({ success: false, message: 'Produce not found' });
    }

    // Only the farmer who listed it can delete it
    if (produce.farmerId !== req.user.id) {
      return res.status(403).json({ success: false, message: 'You can only delete your own produce' });
    }

    // Cannot delete if currently LIVE in an auction
    if (produce.status === 'LIVE') {
      return res.status(400).json({ success: false, message: 'Cannot delete produce that is currently live in an auction' });
    }

    // Cannot delete if SOLD
    if (produce.status === 'SOLD') {
      return res.status(400).json({ success: false, message: 'Cannot delete produce that has been sold' });
    }

    // Cannot delete if COMPLETED with a winning bid (i.e., was sold)
    if (produce.status === 'COMPLETED' && produce.winningBidId) {
      return res.status(400).json({ success: false, message: 'Cannot delete produce that has been sold in an auction' });
    }

    // Refund any pending escrow before deleting associated bids
    const produceBids = await prisma.bid.findMany({
      where: { produceId: id },
      select: { id: true }
    });
    const bidIds = produceBids.map((b) => b.id);
    if (bidIds.length > 0) {
      const pendingEscrows = await prisma.escrowTransaction.findMany({
        where: { bidId: { in: bidIds }, status: 'PENDING' }
      });
      for (const esc of pendingEscrows) {
        await prisma.$transaction(async (tx) => {
          const updated = await tx.escrowTransaction.updateMany({
            where: { id: esc.id, status: 'PENDING' },
            data: { status: 'REFUNDED', rejectedAt: new Date() }
          });
          if (updated.count > 0) {
            await tx.wallet.upsert({
              where: { userId: esc.buyerId },
              update: { balance: { increment: esc.amount } },
              create: { userId: esc.buyerId, balance: esc.amount }
            });
            await tx.transaction.create({
              data: {
                userId: esc.buyerId,
                amount: esc.amount,
                type: 'REFUND',
                status: 'COMPLETED',
                description: `Produce deleted refund (${produce.title})`
              }
            });
          }
        });
      }
      await prisma.bidHistory.deleteMany({ where: { bidId: { in: bidIds } } });
      await prisma.escrowTransaction.deleteMany({ where: { bidId: { in: bidIds } } });
      await prisma.transaction.updateMany({ where: { bidId: { in: bidIds } }, data: { bidId: null } });
    }

    // Delete associated bids first (to avoid foreign key constraints)
    await prisma.bid.deleteMany({ where: { produceId: id } });

    // Delete the produce
    await prisma.produce.delete({ where: { id } });

    res.json({
      success: true,
      message: 'Produce deleted successfully'
    });

  } catch (error) {
    console.error('Delete produce error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete produce: ' + error.message });
  }
});

// Create new auction (farmers only)
router.post('/', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    const {
      title,
      description,
      category,
      variety,
      quantity,
      unit = 'kg',
      basePrice,
      grade,
      harvestDate,
      shelfLife,
      storageTemp,
      certification,
      auctionStartTime,
      auctionEndTime,
      pickupLocation,
      images = []
    } = req.body;

    console.log('Create Auction Request:', {
      body: req.body,
      user: req.user
    });

    // Default start and end times if not provided
    const startTime = auctionStartTime ? new Date(auctionStartTime) : new Date(Date.now() + 60 * 60 * 1000);
    const endTime = auctionEndTime ? new Date(auctionEndTime) : new Date(startTime.getTime() + 24 * 60 * 60 * 1000);

    // Validation
    if (!title || !category || !quantity || !basePrice) {
      console.log('Missing required fields:', { title, category, quantity, basePrice });
      return res.status(400).json({
        success: false,
        message: 'Required fields: title, category, quantity, basePrice'
      });
    }

    // Only validate start time for standalone auctions (no session)
    if (!req.body.sessionId && auctionStartTime && startTime <= new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Auction start time must be in the future'
      });
    }

    if (endTime <= startTime) {
      return res.status(400).json({
        success: false,
        message: 'Auction end time must be after start time'
      });
    }

    // Get user's APMC
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { apmcId: true }
    });

    // Optional: session binding and timing enforcement
    let sessionId = null;
    if (req.body.sessionId) {
      const session = await prisma.auctionSession.findUnique({ where: { id: req.body.sessionId } });
      if (!session) {
        return res.status(400).json({ success: false, message: 'Invalid sessionId' });
      }
      if (user?.apmcId && session.apmcId !== user.apmcId) {
        return res.status(400).json({ success: false, message: 'Session does not belong to your APMC' });
      }

      // Allow listing even if session has started (for late joiners/just-in-time listing)
      // but ensure session hasn't ENDED
      if (['COMPLETED', 'CANCELLED'].includes(session.status)) {
        return res.status(400).json({ success: false, message: 'Cannot list in a completed or cancelled session' });
      }

      sessionId = session.id;
    }

    const produce = await prisma.produce.create({
      data: {
        title,
        description,
        category,
        variety,
        quantity: parseFloat(quantity),
        unit,
        basePrice: parseFloat(basePrice),
        grade,
        harvestDate: harvestDate ? new Date(harvestDate) : null,
        shelfLife: shelfLife ? parseInt(shelfLife) : null,
        storageTemp,
        certification,
        farmerId: req.user.id,
        apmcId: user?.apmcId || req.body.apmcId || null,
        pickupLocation,
        auctionStartTime: sessionId ? new Date(startTime) : startTime,
        auctionEndTime: sessionId ? new Date(endTime) : endTime,
        sessionId,
        images: typeof images === 'string' ? images : JSON.stringify(images),
        isMarketplace: req.body.isMarketplace === true || req.body.isMarketplace === 'true',
        marketplacePrice: req.body.marketplacePrice ? parseFloat(req.body.marketplacePrice) : (req.body.isMarketplace ? parseFloat(basePrice) : null),
        marketplaceListedAt: (req.body.isMarketplace === true || req.body.isMarketplace === 'true') ? new Date() : null,
        status: startTime <= new Date() ? 'LIVE' : 'UPCOMING'
      },
      include: {
        farmer: { select: { name: true } },
        apmc: { select: { name: true, location: true } }
      }
    });

    res.status(201).json({
      success: true,
      message: 'Auction created successfully',
      data: produce
    });

  } catch (error) {
    console.error('Create auction error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create auction'
    });
  }
});

// Get farmer's auctions
router.get('/farmer/auctions', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    const { page = 1, limit = 10, status } = req.query;
    const skip = (page - 1) * limit;

    const where = {
      farmerId: req.user.id,
      ...(status && { status })
    };

    const auctions = await prisma.produce.findMany({
      where,
      include: {
        apmc: { select: { name: true, location: true } },
        winningBid: {
          include: {
            bidder: { select: { id: true, name: true, email: true } }
          }
        },
        bids: {
          orderBy: { amount: 'desc' },
          take: 5,
          include: {
            bidder: { select: { id: true, name: true } }
          }
        },
        _count: { select: { bids: true } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    });

    const total = await prisma.produce.count({ where });

    res.json({
      success: true,
      data: auctions.map(parseImages),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Get farmer auctions error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch farmer auctions'
    });
  }
});

// Get session participants
router.get('/sessions/:id/participants', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const participants = await prisma.bookingRequest.findMany({
      where: {
        sessionId: id,
        status: 'APPROVED'
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            role: true
          }
        }
      }
    });

    const participantsList = participants.map(p => p.user);

    res.json(participantsList);
  } catch (error) {
    console.error('Get participants error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch participants'
    });
  }
});

// Get session bids
router.get('/sessions/:id/bids', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const bids = await prisma.bid.findMany({
      where: {
        produce: { sessionId: id }
      },
      include: {
        bidder: {
          select: {
            id: true,
            name: true,
            role: true
          }
        }
      },
      orderBy: {
        amount: 'desc'
      }
    });

    res.json(bids);
  } catch (error) {
    console.error('Get bids error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch bids'
    });
  }
});

// Place a bid
router.post('/sessions/:id/bid', authenticateToken, authorizeRoles('BUYER'), async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, quantity = 1 } = req.body;

    // Check if session is live
    const session = await prisma.auctionSession.findUnique({
      where: { id }
    });

    if (!session || session.status !== 'LIVE') {
      return res.status(400).json({
        success: false,
        message: 'Session is not active for bidding'
      });
    }

    // Check if user is approved for this session
    const booking = await prisma.bookingRequest.findFirst({
      where: {
        sessionId: id,
        userId: req.user.id,
        status: 'APPROVED'
      }
    });

    if (!booking) {
      return res.status(403).json({
        success: false,
        message: 'You are not approved to bid in this session'
      });
    }

    // Find the currently LIVE produce for this session
    let activeProduce = await prisma.produce.findFirst({
      where: {
        sessionId: id,
        status: 'LIVE'
      },
      include: {
        bids: {
          orderBy: { amount: 'desc' },
          take: 1
        }
      }
    });

    // If no LIVE produce, look for UPCOMING produce to auto-activate
    if (!activeProduce) {
      const nextProduce = await prisma.produce.findFirst({
        where: {
          sessionId: id,
          status: 'UPCOMING'
        },
        orderBy: { auctionStartTime: 'asc' }
      });

      if (nextProduce) {
        // Auto-activate the produce
        activeProduce = await prisma.produce.update({
          where: { id: nextProduce.id },
          data: { status: 'LIVE' },
          include: {
            bids: {
              orderBy: { amount: 'desc' },
              take: 1
            }
          }
        });
        console.log(`Auto-activated produce ${activeProduce.id} for session ${id}`);
      } else {
        // Fallback: Check for APPROVED booking request to auto-create produce
        // This handles cases where farmer was approved but didn't list item manually
        const approvedBooking = await prisma.bookingRequest.findFirst({
          where: {
            sessionId: id,
            status: 'APPROVED',
            role: 'FARMER'
          },
          orderBy: { createdAt: 'asc' }
        });

        if (approvedBooking) {
          // Get farmer's APMC for the produce record
          const farmerId = approvedBooking.userId;
          const farmer = await prisma.user.findUnique({
            where: { id: farmerId },
            select: { apmcId: true }
          });

          // Create new Produce from Booking Request
          activeProduce = await prisma.produce.create({
            data: {
              title: approvedBooking.productName || 'Fresh Produce',
              description: approvedBooking.message || 'Auto-generated from booking request',
              category: 'GENERAL',
              quantity: parseFloat(approvedBooking.quantity) || 100,
              unit: 'kg',
              basePrice: 1000, // Default base price
              farmerId: farmerId,
              apmcId: farmer?.apmcId,
              sessionId: id,
              auctionStartTime: new Date(),
              auctionEndTime: new Date(Date.now() + 60 * 60000), // 1 hour duration
              status: 'LIVE'
            },
            include: {
              bids: true // Empty initially
            }
          });
          console.log(`Auto-created produce ${activeProduce.id} from booking ${approvedBooking.id}`);
        }
      }
    }

    if (!activeProduce) {
      return res.status(400).json({
        success: false,
        message: 'No active or upcoming produce found for bidding in this session'
      });
    }

    const result = await escrowService.placeBidWithEscrow({
      bidderId: req.user.id,
      produceId: activeProduce.id,
      amount: parseFloat(amount),
      quantity: quantity ? parseFloat(quantity) : activeProduce.quantity,
      sessionId: id
    });

    const bid = result.bid;

    // Push live wallet updates to bidder and any refunded outbid users
    const affectedUsers = [req.user.id, ...result.refundedUsers.map((r) => r.userId)];
    await emitWalletUpdatesForResult(req, affectedUsers);

    // Broadcast new bid to all session participants
    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.io) {
        socketService.io.to(`session_${id}`).emit('new_bid', {
          bid,
          currentBid: bid.amount,
          bidderId: req.user.id,
          bidderName: bid.bidder?.name,
          produceId: activeProduce.id,
          timestamp: new Date()
        });
      }
    } catch (socketErr) {
      console.error('Socket broadcast error:', socketErr);
    }

    res.json({
      success: true,
      data: bid,
      walletBalance: result.bidderWalletBalance,
      message: 'Bid placed and funds locked in escrow!'
    });

  } catch (error) {
    if (error instanceof EscrowError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        ...error.details
      });
    }
    console.error('Place bid error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to place bid: ' + error.message
    });
  }
});

// Request spot for session
router.post('/request-spot', authenticateToken, async (req, res) => {
  try {
    const { sessionId, produceId, productName, quantity, grade } = req.body;

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        message: 'Session ID is required'
      });
    }

    // Check if user already has a request for this session
    const existingRequest = await prisma.bookingRequest.findFirst({
      where: {
        sessionId,
        userId: req.user.id
      }
    });

    if (existingRequest) {
      return res.status(400).json({
        success: false,
        message: 'You already have a request for this session'
      });
    }

    const session = await prisma.auctionSession.findUnique({
      where: { id: sessionId },
      include: { apmc: true }
    });

    if (!session) {
      return res.status(404).json({
        success: false,
        message: 'Auction session not found'
      });
    }

    let finalProductName = productName;
    let finalQuantity = parseInt(quantity);
    let finalGrade = grade;

    if (produceId) {
      const produce = await prisma.produce.findFirst({
        where: {
          id: produceId,
          farmerId: req.user.id
        }
      });

      if (!produce) {
        return res.status(404).json({
          success: false,
          message: 'Selected produce not found'
        });
      }

      if (produce.status === 'SOLD' || (produce.status === 'COMPLETED' && produce.winningBidId)) {
        return res.status(400).json({
          success: false,
          message: 'This produce has already been sold and cannot be entered into an auction again'
        });
      }

      if (produce.status === 'LIVE') {
        return res.status(400).json({
          success: false,
          message: 'This produce is currently active in an ongoing auction'
        });
      }

      finalProductName = produce.title;
      finalQuantity = Math.round(produce.quantity);
      finalGrade = produce.grade || finalGrade;

      // Associate produce with this session and update APMC / session timing
      await prisma.produce.update({
        where: { id: produce.id },
        data: {
          sessionId: session.id,
          apmcId: session.apmcId,
          auctionStartTime: session.startTime,
          auctionEndTime: session.endTime
        }
      });
    }

    const booking = await prisma.bookingRequest.create({
      data: {
        sessionId,
        userId: req.user.id,
        role: req.user.role, // Required field from schema
        productName: finalProductName || 'Mixed Produce',
        quantity: finalQuantity || 100,
        grade: finalGrade || 'A',
        status: 'PENDING'
      }
    });

    res.json({
      success: true,
      data: booking
    });

  } catch (error) {
    console.error('Request spot error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to request spot: ' + error.message
    });
  }
});



// Clear all booking requests for farmer
router.delete('/farmer/booking-requests/clear-all', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    await prisma.bookingRequest.deleteMany({
      where: {
        userId: req.user.id
      }
    });

    res.json({
      success: true,
      message: 'All booking requests cleared successfully'
    });
  } catch (error) {
    console.error('Clear all booking requests error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear booking requests'
    });
  }
});

// Delete single booking request
router.delete('/farmer/booking-requests/:id', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    const { id } = req.params;

    const booking = await prisma.bookingRequest.findFirst({
      where: {
        id,
        userId: req.user.id
      }
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking request not found'
      });
    }

    await prisma.bookingRequest.delete({
      where: { id }
    });

    res.json({
      success: true,
      message: 'Booking request deleted successfully'
    });
  } catch (error) {
    console.error('Delete booking request error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete booking request'
    });
  }
});

// Admin: Clear all non-live sessions (SCHEDULED, COMPLETED, CANCELLED)
router.delete('/admin/sessions/clear-non-live', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    // 1. Find sessions to satisfy the condition
    const sessionsToDelete = await prisma.auctionSession.findMany({
      where: {
        status: {
          in: ['SCHEDULED', 'COMPLETED', 'CANCELLED']
        }
      },
      select: { id: true }
    });

    const sessionIds = sessionsToDelete.map(s => s.id);

    if (sessionIds.length === 0) {
      return res.json({
        success: true,
        message: 'No non-live sessions found to clear',
        count: 0
      });
    }

    console.log(`Clearing ${sessionIds.length} sessions:`, sessionIds);

    // Refund any pending escrows for these sessions before unlinking
    const refundedUsers = await escrowService.refundPendingEscrowsForSessions(sessionIds, 'Admin cleared session refund');
    await emitWalletUpdatesForResult(req, refundedUsers.map((r) => r.userId));

    // 2. Perform manual cascade delete/unlink in a transaction
    await prisma.$transaction([
      // Delete dependent BookingRequests
      prisma.bookingRequest.deleteMany({
        where: { sessionId: { in: sessionIds } }
      }),
      // Delete dependent SpotRegistrations
      prisma.spotRegistration.deleteMany({
        where: { sessionId: { in: sessionIds } }
      }),
      // Delete dependent ChatMessages
      prisma.chatMessage.deleteMany({
        where: { sessionId: { in: sessionIds } }
      }),
      // Unlink Produce (set sessionId = null)
      prisma.produce.updateMany({
        where: { sessionId: { in: sessionIds } },
        data: { sessionId: null }
      }),
      // Unlink EscrowTransactions (preserve audit history while allowing session deletion)
      prisma.escrowTransaction.updateMany({
        where: { sessionId: { in: sessionIds } },
        data: { sessionId: null }
      }),
      // Finally, delete the Sessions
      prisma.auctionSession.deleteMany({
        where: { id: { in: sessionIds } }
      })
    ]);

    res.json({
      success: true,
      message: `Cleared ${sessionIds.length} non-live sessions and related data successfully`,
      count: sessionIds.length
    });
  } catch (error) {
    console.error('Clear non-live sessions error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear non-live sessions: ' + error.message
    });
  }
});

// Admin: Clear all processed booking requests (APPROVED, REJECTED)
router.delete('/admin/booking-requests/clear-processed', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const deletedRequests = await prisma.bookingRequest.deleteMany({
      where: {
        status: {
          in: ['APPROVED', 'REJECTED']
        }
      }
    });

    res.json({
      success: true,
      message: `Cleared ${deletedRequests.count} processed booking requests successfully`,
      count: deletedRequests.count
    });
  } catch (error) {
    console.error('Clear processed booking requests error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear processed booking requests'
    });
  }
});

// Track user presence (API based fallback)
router.post('/sessions/:id/enter', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    // We assume produceId is passed or we find active produce for session
    // Actually socketService tracks by produceId for auctions. 
    // If we track session exit, we need session logic. 
    // But user asked for "bid should end", which is Auction level.
    // So let's find the active produce for this session.

    const produce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'LIVE' }
    });

    if (produce) {
      const socketService = req.app.get('socketService');
      socketService.enterAuction(produce.id, req.user.id);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Enter session error:', error);
    res.status(500).json({ success: false });
  }
});

router.post('/sessions/:id/exit', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const produce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'LIVE' }
    });

    if (produce) {
      const socketService = req.app.get('socketService');
      socketService.leaveAuction(produce.id, req.user.id);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Exit session error:', error);
    res.status(500).json({ success: false });
  }
});

router.post('/sessions/:id/end', authenticateToken, authorizeRoles('FARMER'), async (req, res) => {
  try {
    const { id } = req.params;

    // Find active produce for this session
    const produce = await prisma.produce.findFirst({
      where: { sessionId: id, status: 'LIVE' },
      include: { bids: { orderBy: { amount: 'desc' }, take: 1 } }
    });

    if (!produce) {
      return res.status(404).json({ success: false, message: 'No live auction found for this session' });
    }

    // Verify ownership
    if (produce.farmerId !== req.user.id) {
      return res.status(403).json({ success: false, message: 'You are not the owner of this auction' });
    }

    // Trigger end auction
    const socketService = req.app.get('socketService');
    await socketService.endAuction(produce.id);

    res.json({
      success: true,
      message: 'Auction ended successfully',
      winningBid: produce.bids[0] || null
    });
  } catch (error) {
    console.error('End session error:', error);
    res.status(500).json({ success: false, message: 'Failed to end auction' });
  }
});

module.exports = router;