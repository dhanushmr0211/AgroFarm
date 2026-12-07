const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const prisma = require('../config/database');
const escrowService = require('../services/escrowService');
const { EscrowError } = escrowService;

// Get wallet balance and escrow summary
const getWalletSummaryHandler = async (req, res) => {
  try {
    const summary = await escrowService.getWalletSummary(req.user.id, req.user.role);

    res.json({
      success: true,
      data: summary
    });
  } catch (error) {
    console.error('Get wallet error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch wallet details'
    });
  }
};

router.get('/', authenticateToken, getWalletSummaryHandler);
router.get('/balance', authenticateToken, getWalletSummaryHandler);

// Get transaction history
router.get('/transactions', authenticateToken, async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const take = parseInt(limit);
    const skip = (parseInt(page) - 1) * take;

    const where = { userId: req.user.id };

    const transactions = await prisma.transaction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take
    });

    const total = await prisma.transaction.count({ where });

    // Format for frontend
    const formattedTransactions = transactions.map((t) => ({
      id: t.id,
      type:
        t.type === 'WALLET_TOPUP' || t.type === 'REFUND' || t.type === 'SALES_REVENUE'
          ? 'credit'
          : 'debit',
      rawType: t.type,
      amount: t.amount,
      description: t.description || t.type,
      date: t.createdAt.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }),
      time: t.createdAt.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }),
      createdAt: t.createdAt,
      status: t.status.toLowerCase()
    }));

    res.json({
      success: true,
      data: formattedTransactions,
      pagination: {
        total,
        page: parseInt(page),
        limit: take,
        totalPages: Math.ceil(total / take)
      }
    });
  } catch (error) {
    console.error('Get transactions error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch transactions'
    });
  }
});

// Get escrow transactions details (active by default, or all with ?includeHistory=true)
router.get('/escrow', authenticateToken, async (req, res) => {
  try {
    const role = req.user.role;
    const userId = req.user.id;
    const includeHistory = req.query.includeHistory === 'true';

    const where = role === 'BUYER' ? { buyerId: userId } : { farmerId: userId };

    const escrowItems = await prisma.escrowTransaction.findMany({
      where: {
        ...where,
        ...(includeHistory ? {} : { status: { in: ['PENDING', 'ACCEPTED'] } })
      },
      include: {
        bid: {
          include: {
            produce: true,
            orders: {
              select: {
                id: true,
                status: true,
                trackingNumber: true,
                expectedDeliveryDate: true,
                deliveredAt: true
              }
            }
          }
        },
        farmer: { select: { id: true, name: true } },
        buyer: { select: { id: true, name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const formattedEscrow = escrowItems.map((item) => {
      const order = item.bid?.orders?.[0] || null;
      return {
        id: item.id,
        bidId: item.bidId,
        produceId: item.bid?.produceId || null,
        amount: item.amount,
        description: item.bid?.produce?.title || 'Auction Lot',
        quantity: item.bid?.quantity || item.bid?.produce?.quantity || null,
        unit: item.bid?.produce?.unit || 'kg',
        farmer: item.farmer?.name,
        buyer: item.buyer?.name,
        date: item.createdAt.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }),
        createdAt: item.createdAt,
        acceptedAt: item.acceptedAt,
        releasedAt: item.releasedAt,
        rejectedAt: item.rejectedAt,
        expectedRelease:
          item.status === 'RELEASED'
            ? 'Released'
            : item.status === 'REFUNDED' || item.status === 'REJECTED'
              ? 'Refunded'
              : order?.status === 'SHIPPED'
                ? 'In Transit (Pending Delivery)'
                : item.status === 'ACCEPTED'
                  ? 'Pending Delivery Confirmation'
                  : 'Active Bidding Lock',
        status: item.status,
        orderId: order?.id || null,
        orderStatus: order?.status || null,
        trackingNumber: order?.trackingNumber || null
      };
    });

    res.json({
      success: true,
      data: formattedEscrow
    });
  } catch (error) {
    console.error('Get escrow error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch escrow details'
    });
  }
});

// Withdraw funds from available wallet balance
router.post('/withdraw', authenticateToken, async (req, res) => {
  try {
    const { amount, accountDetails } = req.body;

    const result = await escrowService.withdrawFromWallet({
      userId: req.user.id,
      amount,
      accountDetails: accountDetails || 'Verified Bank Account'
    });

    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.emitWalletUpdate) {
        await socketService.emitWalletUpdate(req.user.id, { reason: 'WITHDRAWAL' });
      }
    } catch (socketErr) {
      console.error('Wallet socket emit error on withdrawal:', socketErr);
    }

    res.json({
      success: true,
      message: `₹${parseFloat(amount).toLocaleString('en-IN')} withdrawn successfully!`,
      data: result
    });
  } catch (error) {
    if (error instanceof EscrowError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message
      });
    }
    console.error('Withdraw error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to process withdrawal'
    });
  }
});

module.exports = router;
