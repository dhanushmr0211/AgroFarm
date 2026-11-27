const express = require('express');
const router = express.Router();
const prisma = require('../config/database');
const { authenticateToken, authorizeRoles } = require('../middleware/auth');
const escrowService = require('../services/escrowService');
const { EscrowError } = escrowService;

// Helper to safely parse images
const parseImages = (item) => {
  if (!item) return item;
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

/**
 * GET /api/marketplace
 * Browse all produce items listed in the marketplace.
 * Continuous monitoring: indicates whether produce is live in auction, sold, or available.
 */
router.get('/', async (req, res) => {
  try {
    const {
      category,
      grade,
      apmcId,
      search,
      includeSold = 'false',
      page = 1,
      limit = 24
    } = req.query;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const where = {
      isMarketplace: true,
      ...(includeSold === 'true' ? {} : { status: { not: 'SOLD' } }),
      ...(category && category !== 'ALL' && { category }),
      ...(grade && grade !== 'ALL' && { grade }),
      ...(apmcId && apmcId !== 'ALL' && { apmcId }),
      ...(search && {
        OR: [
          { title: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
          { category: { contains: search, mode: 'insensitive' } }
        ]
      })
    };

    const [items, total] = await Promise.all([
      prisma.produce.findMany({
        where,
        include: {
          farmer: {
            select: {
              id: true,
              name: true,
              location: true,
              phone: true,
              rating: true
            }
          },
          apmc: {
            select: {
              id: true,
              name: true,
              location: true,
              state: true
            }
          },
          winningBid: {
            select: {
              id: true,
              amount: true,
              bidder: { select: { id: true, name: true } }
            }
          },
          _count: {
            select: { bids: true }
          }
        },
        orderBy: [
          { status: 'asc' }, // LIVE / UPCOMING first, SOLD last
          { marketplaceListedAt: 'desc' },
          { createdAt: 'desc' }
        ],
        skip,
        take: parseInt(limit)
      }),
      prisma.produce.count({ where })
    ]);

    const formatted = items.map((item) => {
      const parsed = parseImages(item);
      const effectivePrice = item.marketplacePrice != null && item.marketplacePrice > 0
        ? item.marketplacePrice
        : item.basePrice;

      return {
        ...parsed,
        effectivePrice,
        inLiveAuction: item.status === 'LIVE',
        isSold: item.status === 'SOLD',
        isAvailableForDirectBuy: item.status !== 'SOLD' && item.status !== 'FINALIZING'
      };
    });

    res.json({
      success: true,
      data: formatted,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Marketplace fetch error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch marketplace produce',
      error: error.message
    });
  }
});

/**
 * GET /api/marketplace/:id
 * Retrieve single produce item with detailed marketplace and auction status.
 */
router.get('/:id', async (req, res) => {
  try {
    const item = await prisma.produce.findUnique({
      where: { id: req.params.id },
      include: {
        farmer: {
          select: {
            id: true,
            name: true,
            location: true,
            phone: true,
            rating: true,
            avatar: true
          }
        },
        apmc: {
          select: {
            id: true,
            name: true,
            location: true,
            state: true
          }
        },
        winningBid: {
          select: {
            id: true,
            amount: true,
            bidder: { select: { id: true, name: true } }
          }
        },
        session: {
          select: {
            id: true,
            status: true,
            startTime: true,
            endTime: true
          }
        }
      }
    });

    if (!item) {
      return res.status(404).json({ success: false, message: 'Produce not found' });
    }

    const parsed = parseImages(item);
    const effectivePrice = item.marketplacePrice != null && item.marketplacePrice > 0
      ? item.marketplacePrice
      : item.basePrice;

    res.json({
      success: true,
      data: {
        ...parsed,
        effectivePrice,
        inLiveAuction: item.status === 'LIVE',
        isSold: item.status === 'SOLD',
        isAvailableForDirectBuy: item.status !== 'SOLD' && item.status !== 'FINALIZING'
      }
    });
  } catch (error) {
    console.error('Marketplace single item error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch produce details',
      error: error.message
    });
  }
});

/**
 * POST /api/marketplace/:id/toggle
 * Farmer toggles listing in marketplace ("Put to Marketplace" / "Remove from Marketplace").
 * Can also specify or update a custom direct buy marketplace price.
 */
router.post('/:id/toggle', authenticateToken, authorizeRoles('FARMER', 'ADMIN'), async (req, res) => {
  try {
    const { id } = req.params;
    const { isMarketplace, marketplacePrice } = req.body;

    const produce = await prisma.produce.findUnique({
      where: { id }
    });

    if (!produce) {
      return res.status(404).json({ success: false, message: 'Produce not found' });
    }

    // Must be the owner or admin
    if (produce.farmerId !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Unauthorized to modify this produce' });
    }

    // If already sold, cannot put to marketplace
    if (produce.status === 'SOLD') {
      return res.status(400).json({
        success: false,
        message: 'This produce has already been sold and cannot be listed in the marketplace'
      });
    }

    const newIsMarketplace = typeof isMarketplace === 'boolean' ? isMarketplace : !produce.isMarketplace;
    const parsedPrice = marketplacePrice != null && !isNaN(parseFloat(marketplacePrice))
      ? parseFloat(marketplacePrice)
      : produce.marketplacePrice || produce.basePrice;

    const updated = await prisma.produce.update({
      where: { id },
      data: {
        isMarketplace: newIsMarketplace,
        marketplacePrice: parsedPrice,
        marketplaceListedAt: newIsMarketplace ? new Date() : null
      },
      include: {
        apmc: { select: { name: true, location: true } }
      }
    });

    // Notify connected clients via socket
    const socketService = req.app.get('socketService');
    if (socketService?.io) {
      socketService.io.emit('marketplace_updated', {
        produceId: id,
        isMarketplace: newIsMarketplace,
        marketplacePrice: parsedPrice,
        title: updated.title
      });
    }

    res.json({
      success: true,
      message: newIsMarketplace
        ? 'Produce successfully listed in Marketplace!'
        : 'Produce removed from Marketplace',
      data: parseImages(updated)
    });
  } catch (error) {
    console.error('Toggle marketplace error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update marketplace status',
      error: error.message
    });
  }
});

/**
 * POST /api/marketplace/:id/buy
 * Buyer directly purchases produce from the marketplace using escrow protection.
 * Atomically deducts buyer wallet, generates winning Bid, locks Escrow, marks Produce SOLD, and creates Order.
 */
router.post('/:id/buy', authenticateToken, authorizeRoles('BUYER'), async (req, res) => {
  try {
    const { id } = req.params;
    const { deliveryAddress } = req.body;

    const result = await escrowService.buyProduceFromMarketplace({
      buyerId: req.user.id,
      produceId: id,
      deliveryAddress
    });

    // Broadcast real-time updates via Socket.IO
    const socketService = req.app.get('socketService');
    if (socketService) {
      if (socketService.emitWalletUpdate) {
        await socketService.emitWalletUpdate(req.user.id, { reason: 'MARKETPLACE_BUY' });
        await socketService.emitWalletUpdate(result.farmerId, { reason: 'MARKETPLACE_SOLD' });
        for (const r of result.refundedUsers) {
          await socketService.emitWalletUpdate(r.userId, { reason: 'AUCTION_REFUND', amount: r.amount });
        }
      }

      if (socketService.io) {
        socketService.io.emit('marketplace_updated', {
          produceId: id,
          status: 'SOLD',
          isSold: true
        });
        socketService.io.emit('produce_sold', {
          produceId: id,
          amount: result.purchasePrice,
          buyerId: req.user.id,
          method: 'MARKETPLACE'
        });
      }
    }

    res.json({
      success: true,
      message: 'Purchase completed successfully with Escrow protection!',
      data: {
        orderId: result.order.id,
        produceId: id,
        amount: result.purchasePrice,
        escrowId: result.escrow.id,
        buyerWalletBalance: result.buyerWalletBalance,
        status: result.order.status
      }
    });
  } catch (error) {
    console.error('Marketplace buy error:', error);
    if (error instanceof EscrowError) {
      return res.status(error.statusCode || 400).json({
        success: false,
        message: error.message
      });
    }
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to complete marketplace purchase'
    });
  }
});

module.exports = router;
