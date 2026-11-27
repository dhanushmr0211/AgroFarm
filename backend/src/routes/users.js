const express = require('express');
const router = express.Router();
const { authenticateToken, authorizeRoles } = require('../middleware/auth');
const prisma = require('../config/database');
const escrowService = require('../services/escrowService');
const { EscrowError } = escrowService;

// Get user profile
router.get('/profile', authenticateToken, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: {
        apmc: { select: { name: true, location: true } },
        wallet: true
      }
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Remove sensitive data
    const { password, ...userProfile } = user;

    res.json({
      success: true,
      data: userProfile
    });

  } catch (error) {
    console.error('Get profile error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch user profile'
    });
  }
});

// Update user profile
router.put('/profile', authenticateToken, async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      address,
      profileImage,
      notificationPreferences,
      bio,
      companyName,
      gstNumber
    } = req.body;

    // Check if email is already taken by another user
    if (email && email !== req.user.email) {
      const existingUser = await prisma.user.findUnique({
        where: { email }
      });

      if (existingUser) {
        return res.status(400).json({
          success: false,
          message: 'Email already registered'
        });
      }
    }

    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        ...(name && { name }),
        ...(email && { email }),
        ...(phone && { phone }),
        ...(address && { address }),
        ...(profileImage && { profileImage }),
        ...(notificationPreferences && { notificationPreferences }),
        ...(bio && { bio }),
        ...(companyName && { companyName }),
        ...(gstNumber && { gstNumber })
      },
      include: {
        apmc: { select: { name: true, location: true } },
        wallet: true
      }
    });

    // Remove sensitive data
    const { password, ...userProfile } = updatedUser;

    res.json({
      success: true,
      message: 'Profile updated successfully',
      data: userProfile
    });

  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update profile'
    });
  }
});

// Get user dashboard stats
router.get('/dashboard-stats', authenticateToken, async (req, res) => {
  try {
    let stats = {};

    if (req.user.role === 'FARMER') {
      // Farmer dashboard stats
      const [
        totalAuctions,
        liveAuctions,
        completedAuctions,
        soldProduceCount,
        totalEarningsOrders,
        wonBidsEarnings,
        pendingOrders
      ] = await Promise.all([
        prisma.produce.count({ where: { farmerId: req.user.id } }),
        prisma.produce.count({
          where: {
            farmerId: req.user.id,
            status: 'LIVE'
          }
        }),
        prisma.produce.count({
          where: {
            farmerId: req.user.id,
            status: { in: ['COMPLETED', 'SOLD'] }
          }
        }),
        prisma.produce.count({
          where: {
            farmerId: req.user.id,
            status: 'SOLD'
          }
        }),
        prisma.order.aggregate({
          where: {
            farmerId: req.user.id,
            status: { in: ['CONFIRMED', 'DELIVERED', 'SHIPPED'] }
          },
          _sum: { amount: true }
        }),
        prisma.bid.aggregate({
          where: {
            status: 'WON',
            produce: {
              farmerId: req.user.id
            }
          },
          _sum: { amount: true }
        }),
        prisma.order.count({
          where: {
            farmerId: req.user.id,
            status: { in: ['CONFIRMED', 'SHIPPED'] }
          }
        })
      ]);

      const calculatedEarnings = Math.max(
        totalEarningsOrders._sum.amount || 0,
        wonBidsEarnings._sum.amount || 0
      );

      stats = {
        totalAuctions,
        liveAuctions,
        completedAuctions,
        soldProduceCount,
        totalEarnings: calculatedEarnings,
        pendingOrders
      };

    } else if (req.user.role === 'BUYER') {
      // Buyer dashboard stats
      const [
        totalBids,
        wonBids,
        activeBids,
        totalSpentOrders,
        wonBidsTotal,
        pendingOrders
      ] = await Promise.all([
        prisma.bid.count({ where: { bidderId: req.user.id } }),
        prisma.bid.count({
          where: {
            bidderId: req.user.id,
            status: 'WON'
          }
        }),
        prisma.bid.count({
          where: {
            bidderId: req.user.id,
            status: 'ACTIVE'
          }
        }),
        prisma.order.aggregate({
          where: {
            buyerId: req.user.id,
            status: { in: ['CONFIRMED', 'DELIVERED', 'SHIPPED'] }
          },
          _sum: { amount: true }
        }),
        prisma.bid.aggregate({
          where: {
            bidderId: req.user.id,
            status: 'WON'
          },
          _sum: { amount: true }
        }),
        prisma.order.count({
          where: {
            buyerId: req.user.id,
            status: { in: ['CONFIRMED', 'SHIPPED'] }
          }
        })
      ]);

      const calculatedSpent = Math.max(
        totalSpentOrders._sum.amount || 0,
        wonBidsTotal._sum.amount || 0
      );

      stats = {
        totalBids,
        wonBids,
        activeBids,
        totalSpent: calculatedSpent,
        pendingOrders: pendingOrders || wonBids
      };

    } else if (req.user.role === 'ADMIN') {
      // Admin dashboard stats
      const [
        totalSessions,
        completedSessions,
        cancelledSessions,
        highestBidRecord
      ] = await Promise.all([
        prisma.auctionSession.count({ where: { createdBy: req.user.id } }),
        prisma.auctionSession.count({ where: { createdBy: req.user.id, status: 'COMPLETED' } }),
        prisma.auctionSession.count({ where: { createdBy: req.user.id, status: 'CANCELLED' } }),
        prisma.bid.findFirst({
          where: {
            status: 'WON',
            produce: {
              session: {
                createdBy: req.user.id
              }
            }
          },
          orderBy: {
            amount: 'desc'
          },
          select: {
            amount: true
          }
        })
      ]);

      stats = {
        totalSessions,
        completedSessions,
        cancelledSessions,
        highestBid: highestBidRecord?.amount || 0
      };
    }

    res.json({
      success: true,
      data: stats
    });

  } catch (error) {
    console.error('Get dashboard stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard stats'
    });
  }
});

// Get user orders
router.get('/orders', authenticateToken, async (req, res) => {
  try {
    const { page = 1, limit = 10, status } = req.query;
    const skip = (page - 1) * limit;

    // Auto-create orders for any won bids that don't have an order record yet
    if (req.user.role === 'BUYER') {
      try {
        const wonBidsWithoutOrders = await prisma.bid.findMany({
          where: {
            bidderId: req.user.id,
            status: 'WON',
            orders: { none: {} }
          },
          include: { produce: true }
        });

        for (const wonBid of wonBidsWithoutOrders) {
          if (wonBid.produce) {
            await prisma.order.create({
              data: {
                buyerId: req.user.id,
                farmerId: wonBid.produce.farmerId,
                produceId: wonBid.produce.id,
                bidId: wonBid.id,
                quantity: wonBid.quantity || wonBid.produce.quantity,
                amount: wonBid.amount,
                status: 'CONFIRMED',
                deliveryAddress: req.user.address || 'APMC Mandi Lot Pickup'
              }
            });
          }
        }
      } catch (syncErr) {
        console.error('Order sync error:', syncErr);
      }
    }

    const where = {
      ...(req.user.role === 'BUYER' ? { buyerId: req.user.id } : { farmerId: req.user.id }),
      ...(status && { status })
    };

    const orders = await prisma.order.findMany({
      where,
      include: {
        buyer: { select: { id: true, name: true, phone: true } },
        farmer: { select: { id: true, name: true, phone: true } },
        produce: { select: { id: true, title: true, images: true, unit: true, category: true, grade: true, pickupLocation: true } },
        bid: {
          select: {
            id: true,
            amount: true,
            paymentStatus: true,
            escrowTransaction: {
              select: {
                id: true,
                status: true,
                amount: true,
                acceptedAt: true,
                releasedAt: true,
                rejectedAt: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    });

    const total = await prisma.order.count({ where });

    res.json({
      success: true,
      data: orders,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / limit)
      }
    });

  } catch (error) {
    console.error('Get user orders error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch orders'
    });
  }
});

// Update order status (farmers ship, buyers/admins confirm delivery to release escrow, or cancel to refund)
router.put('/orders/:id/status', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, trackingNumber } = req.body;

    const result = await escrowService.updateOrderStatusWithEscrow({
      orderId: id,
      actorId: req.user.id,
      actorRole: req.user.role,
      status,
      trackingNumber
    });

    // Emit live wallet updates to farmer & buyer if escrow was released or refunded
    try {
      const socketService = req.app.get('socketService');
      if (socketService && socketService.emitWalletUpdate) {
        for (const uid of result.affectedUsers) {
          await socketService.emitWalletUpdate(uid, {
            reason: result.escrowAction === 'RELEASED' ? 'ESCROW_RELEASED' : 'ORDER_REFUNDED',
            orderId: id
          });
        }
      }
    } catch (socketErr) {
      console.error('Wallet socket emit error on order update:', socketErr);
    }

    const message =
      result.escrowAction === 'RELEASED'
        ? 'Delivery confirmed and escrow funds released to farmer wallet!'
        : result.escrowAction === 'REFUNDED'
          ? 'Order cancelled and escrow funds refunded to buyer wallet!'
          : 'Order status updated successfully';

    res.json({
      success: true,
      message,
      escrowAction: result.escrowAction,
      data: result.order
    });

  } catch (error) {
    if (error instanceof EscrowError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        ...error.details
      });
    }
    console.error('Update order status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update order status'
    });
  }
});

// Get all users (admin only)
router.get('/', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { page = 1, limit = 20, role, search } = req.query;
    const skip = (page - 1) * limit;

    const where = {
      ...(role && { role }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } }
        ]
      })
    };

    const users = await prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        createdAt: true,
        apmc: { select: { name: true, location: true } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    });

    const total = await prisma.user.count({ where });

    res.json({
      success: true,
      data: users,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / limit)
      }
    });

  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch users'
    });
  }
});

// Toggle user active status (admin only)
router.put('/:id/toggle-status', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    const { id } = req.params;

    const user = await prisma.user.findUnique({
      where: { id }
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const updatedUser = await prisma.user.update({
      where: { id },
      data: { isActive: !user.isActive },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true
      }
    });

    res.json({
      success: true,
      message: `User ${updatedUser.isActive ? 'activated' : 'deactivated'} successfully`,
      data: updatedUser
    });

  } catch (error) {
    console.error('Toggle user status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to toggle user status'
    });
  }
});

// Admin: Get user statistics
router.get('/statistics', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  try {
    // Get total user count
    const totalUsers = await prisma.user.count();

    // Get user count by role
    const usersByRole = await prisma.user.groupBy({
      by: ['role'],
      _count: {
        role: true
      }
    });

    // Get active vs inactive users
    const activeUsers = await prisma.user.count({
      where: { isActive: true }
    });

    const inactiveUsers = await prisma.user.count({
      where: { isActive: false }
    });

    // Get recent registrations (last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const recentRegistrations = await prisma.user.count({
      where: {
        createdAt: {
          gte: thirtyDaysAgo
        }
      }
    });

    // Get registrations by APMC
    const usersByApmc = await prisma.user.groupBy({
      by: ['apmcId'],
      _count: {
        apmcId: true
      },
      where: {
        apmcId: {
          not: null
        }
      }
    });

    // Get APMC names for the grouped data
    const apmcIds = usersByApmc.map(item => item.apmcId).filter(Boolean);
    const apmcs = await prisma.aPMC.findMany({
      where: {
        id: {
          in: apmcIds
        }
      },
      select: {
        id: true,
        name: true,
        location: true
      }
    });

    // Map APMC data with user counts
    const usersByApmcWithNames = usersByApmc.map(item => {
      const apmc = apmcs.find(a => a.id === item.apmcId);
      return {
        apmcId: item.apmcId,
        apmcName: apmc ? `${apmc.name}, ${apmc.location}` : 'Unknown APMC',
        userCount: item._count.apmcId
      };
    });

    // Format role data
    const roleStats = {
      FARMER: 0,
      BUYER: 0,
      ADMIN: 0
    };

    usersByRole.forEach(item => {
      roleStats[item.role] = item._count.role;
    });

    const statistics = {
      totalUsers,
      activeUsers,
      inactiveUsers,
      recentRegistrations,
      usersByRole: roleStats,
      usersByApmc: usersByApmcWithNames
    };

    res.json({
      success: true,
      data: statistics
    });

  } catch (error) {
    console.error('Get user statistics error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch user statistics'
    });
  }
});

module.exports = router;