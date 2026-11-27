const prisma = require('../config/database');

class EscrowError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.name = 'EscrowError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

class EscrowService {
  /**
   * Refund all PENDING escrow transactions for a list of bids inside an existing Prisma tx.
   * Returns an array of { userId, amount, bidId } for socket notifications.
   */
  async _refundPendingEscrowsForBids(tx, bids, reasonPrefix = 'Outbid refund', nextBidStatus = 'OUTBID') {
    const refundedUsers = [];

    for (const bid of bids) {
      // Mark active bid as OUTBID / LOST / CANCELLED if still ACTIVE
      if (bid.status === 'ACTIVE') {
        await tx.bid.updateMany({
          where: { id: bid.id, status: 'ACTIVE' },
          data: { status: nextBidStatus, paymentStatus: 'REFUNDED' }
        });
      }

      const escrow = await tx.escrowTransaction.findUnique({
        where: { bidId: bid.id }
      });

      if (escrow && escrow.status === 'PENDING') {
        const updated = await tx.escrowTransaction.updateMany({
          where: { id: escrow.id, status: 'PENDING' },
          data: { status: 'REFUNDED', rejectedAt: new Date() }
        });

        if (updated.count > 0) {
          await tx.wallet.upsert({
            where: { userId: escrow.buyerId },
            update: { balance: { increment: escrow.amount } },
            create: { userId: escrow.buyerId, balance: escrow.amount }
          });

          await tx.transaction.create({
            data: {
              userId: escrow.buyerId,
              amount: escrow.amount,
              type: 'REFUND',
              status: 'COMPLETED',
              bidId: bid.id,
              description: `${reasonPrefix} (${bid.produceTitle || 'Auction lot'})`
            }
          });

          refundedUsers.push({
            userId: escrow.buyerId,
            amount: escrow.amount,
            bidId: bid.id
          });
        }
      }
    }

    return refundedUsers;
  }

  /**
   * Get available wallet balance and active locked escrow balance for a user.
   */
  async getWalletSummary(userId, role) {
    let wallet = await prisma.wallet.findUnique({
      where: { userId }
    });

    if (!wallet) {
      wallet = await prisma.wallet.create({
        data: { userId, balance: 0 }
      });
    }

    let escrowBalance = 0;
    if (role === 'BUYER') {
      const result = await prisma.escrowTransaction.aggregate({
        where: {
          buyerId: userId,
          status: { in: ['PENDING', 'ACCEPTED'] }
        },
        _sum: { amount: true }
      });
      escrowBalance = result._sum.amount || 0;
    } else if (role === 'FARMER') {
      const result = await prisma.escrowTransaction.aggregate({
        where: {
          farmerId: userId,
          status: { in: ['PENDING', 'ACCEPTED'] }
        },
        _sum: { amount: true }
      });
      escrowBalance = result._sum.amount || 0;
    }

    return {
      balance: wallet.balance,
      escrowBalance
    };
  }

  /**
   * Place a bid atomically:
   * 1. Validate produce is LIVE and bid beats current highest bid.
   * 2. Refund any existing ACTIVE bids' PENDING escrow (including same user raising their own bid).
   * 3. Atomically check and deduct new bid amount from bidder's Wallet.balance.
   * 4. Create Bid, BidHistory, EscrowTransaction (PENDING), and BID_PAYMENT Transaction.
   */
  async placeBidWithEscrow({
    bidderId,
    produceId,
    amount,
    quantity,
    sessionId = null,
    enforceMinIncrement = false
  }) {
    const parsedAmount = parseFloat(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new EscrowError('Valid bid amount is required', 400);
    }

    return prisma.$transaction(async (tx) => {
      const produce = await tx.produce.findUnique({
        where: { id: produceId },
        include: {
          bids: {
            where: { status: 'ACTIVE' },
            orderBy: { amount: 'desc' }
          }
        }
      });

      if (!produce) {
        throw new EscrowError('Auction not found', 404);
      }

      if (produce.status !== 'LIVE') {
        throw new EscrowError('Auction is not currently live', 400);
      }

      if (!produce.sessionId && produce.auctionEndTime && new Date() > new Date(produce.auctionEndTime)) {
        throw new EscrowError('Auction has ended', 400);
      }

      if (produce.farmerId === bidderId) {
        throw new EscrowError('Farmers cannot bid on their own produce', 400);
      }

      const currentHighestBid = produce.bids[0]?.amount || produce.basePrice;
      if (parsedAmount <= currentHighestBid) {
        throw new EscrowError(
          `Bid must be higher than current bid of ₹${currentHighestBid.toLocaleString('en-IN')}`,
          400
        );
      }

      if (enforceMinIncrement) {
        const minimumBid = currentHighestBid + produce.basePrice * 0.01;
        if (parsedAmount < minimumBid) {
          throw new EscrowError(
            `Minimum bid increment is ₹${Math.ceil(minimumBid - currentHighestBid)}`,
            400
          );
        }
      }

      // Refund any currently active bids' pending escrow first
      // (This also unlocks the current bidder's prior bid if they are raising their own bid)
      const previousActiveBids = produce.bids.map((b) => ({
        ...b,
        produceTitle: produce.title
      }));
      const refundedUsers = await this._refundPendingEscrowsForBids(
        tx,
        previousActiveBids,
        'Outbid refund',
        'OUTBID'
      );

      // Ensure bidder wallet exists
      await tx.wallet.upsert({
        where: { userId: bidderId },
        update: {},
        create: { userId: bidderId, balance: 0 }
      });

      // Atomic conditional balance deduction (prevents double-spend / negative balance)
      const deducted = await tx.wallet.updateMany({
        where: {
          userId: bidderId,
          balance: { gte: parsedAmount }
        },
        data: {
          balance: { decrement: parsedAmount }
        }
      });

      if (deducted.count === 0) {
        const currentWallet = await tx.wallet.findUnique({
          where: { userId: bidderId }
        });
        const available = currentWallet?.balance || 0;
        throw new EscrowError(
          `Insufficient wallet balance. Available: ₹${available.toLocaleString('en-IN')}, Required: ₹${parsedAmount.toLocaleString('en-IN')}. Please add funds to continue bidding.`,
          400,
          {
            code: 'INSUFFICIENT_BALANCE',
            availableBalance: available,
            requiredAmount: parsedAmount,
            shortfall: Math.max(0, parsedAmount - available)
          }
        );
      }

      // Create new bid
      const newBid = await tx.bid.create({
        data: {
          amount: parsedAmount,
          quantity: quantity ? parseFloat(quantity) : produce.quantity,
          bidderId,
          produceId,
          status: 'ACTIVE',
          paymentStatus: 'PENDING'
        },
        include: {
          bidder: { select: { id: true, name: true, role: true } }
        }
      });

      // Update produce current bid & winningBidId
      await tx.produce.update({
        where: { id: produceId },
        data: {
          currentBid: parsedAmount,
          winningBidId: newBid.id
        }
      });

      // Create bid history entry
      await tx.bidHistory.create({
        data: {
          bidId: newBid.id,
          amount: parsedAmount,
          timestamp: new Date()
        }
      });

      // Create escrow record (funds are now locked in PENDING escrow)
      const escrow = await tx.escrowTransaction.create({
        data: {
          bidId: newBid.id,
          amount: parsedAmount,
          status: 'PENDING',
          farmerId: produce.farmerId,
          buyerId: bidderId,
          sessionId: produce.sessionId || sessionId || null
        }
      });

      // Create debit transaction ledger entry for bidder
      await tx.transaction.create({
        data: {
          userId: bidderId,
          amount: parsedAmount,
          type: 'BID_PAYMENT',
          status: 'COMPLETED',
          bidId: newBid.id,
          description: `Escrow locked for bid on ${produce.title}`
        }
      });

      const updatedWallet = await tx.wallet.findUnique({
        where: { userId: bidderId }
      });

      return {
        bid: newBid,
        produce,
        escrow,
        refundedUsers,
        bidderWalletBalance: updatedWallet?.balance || 0
      };
    }, { timeout: 15000 });
  }

  /**
   * Atomically finalize an auction lot (accept-turn, timeout-turn, pass-turn, cron, endAuction).
   * - Uses an atomic status claim so concurrent callers (e.g. multiple clients hitting timeout-turn)
   *   cannot double-finalize or double-refund.
   * - If sold: marks highest bid WON, accepts its EscrowTransaction (PENDING -> ACCEPTED),
   *   refunds any other PENDING escrows, marks produce SOLD, and creates Order (CONFIRMED).
   * - If unsold / forceUnsold: marks produce COMPLETED, refunds all PENDING escrows to buyers.
   */
  async finalizeProduceAuction({
    produceId,
    forceUnsold = false,
    targetFromStatuses = ['LIVE']
  }) {
    return prisma.$transaction(async (tx) => {
      // Atomically claim the produce for finalization to prevent concurrent race conditions
      const claimed = await tx.produce.updateMany({
        where: {
          id: produceId,
          status: { in: targetFromStatuses }
        },
        data: {
          status: 'FINALIZING'
        }
      });

      const produce = await tx.produce.findUnique({
        where: { id: produceId },
        include: {
          farmer: { select: { id: true, name: true } },
          bids: {
            where: { status: 'ACTIVE' },
            orderBy: { amount: 'desc' },
            include: {
              bidder: { select: { id: true, name: true, address: true } }
            }
          }
        }
      });

      if (!produce) {
        throw new EscrowError('Produce not found', 404);
      }

      if (claimed.count === 0) {
        return {
          alreadyFinalized: true,
          produce,
          highestBid: null,
          refundedUsers: [],
          sold: produce.status === 'SOLD'
        };
      }

      const highestBid = !forceUnsold && produce.bids.length > 0 ? produce.bids[0] : null;
      let refundedUsers = [];
      let createdOrder = null;

      if (highestBid) {
        // 1. Mark highest bid as WON
        await tx.bid.update({
          where: { id: highestBid.id },
          data: { status: 'WON' }
        });

        // 2. Mark any remaining ACTIVE bids as LOST and refund their PENDING escrows if any
        const losingBids = produce.bids
          .filter((b) => b.id !== highestBid.id)
          .map((b) => ({ ...b, produceTitle: produce.title }));

        if (losingBids.length > 0) {
          refundedUsers = await this._refundPendingEscrowsForBids(
            tx,
            losingBids,
            'Auction closed refund',
            'LOST'
          );
        }

        // 3. Move winning bid's escrow from PENDING -> ACCEPTED
        await tx.escrowTransaction.updateMany({
          where: {
            bidId: highestBid.id,
            status: 'PENDING'
          },
          data: {
            status: 'ACCEPTED',
            acceptedAt: new Date()
          }
        });

        // 4. Mark produce SOLD
        await tx.produce.update({
          where: { id: produceId },
          data: {
            status: 'SOLD',
            winningBidId: highestBid.id,
            currentBid: highestBid.amount
          }
        });

        // 5. Ensure confirmed Order exists for winning bid
        const existingOrder = await tx.order.findUnique({
          where: { bidId: highestBid.id }
        });

        if (!existingOrder) {
          createdOrder = await tx.order.create({
            data: {
              buyerId: highestBid.bidderId,
              farmerId: produce.farmerId,
              produceId: produce.id,
              bidId: highestBid.id,
              quantity: produce.quantity,
              amount: highestBid.amount,
              status: 'CONFIRMED',
              deliveryAddress: highestBid.bidder?.address || 'APMC Mandi Lot Pickup',
              expectedDeliveryDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
            }
          });
        } else {
          createdOrder = existingOrder;
        }
      } else {
        // Unsold or passed without selling: refund all active/pending escrows
        const activeBids = produce.bids.map((b) => ({
          ...b,
          produceTitle: produce.title
        }));

        if (activeBids.length > 0) {
          refundedUsers = await this._refundPendingEscrowsForBids(
            tx,
            activeBids,
            forceUnsold ? 'Lot passed by farmer refund' : 'Unsold auction refund',
            forceUnsold ? 'CANCELLED' : 'LOST'
          );
        }

        // Also catch any orphaned PENDING escrows for bids on this produce
        const extraPendingEscrows = await tx.escrowTransaction.findMany({
          where: {
            status: 'PENDING',
            bid: { produceId }
          }
        });

        for (const escrow of extraPendingEscrows) {
          const updated = await tx.escrowTransaction.updateMany({
            where: { id: escrow.id, status: 'PENDING' },
            data: { status: 'REFUNDED', rejectedAt: new Date() }
          });
          if (updated.count > 0) {
            await tx.wallet.upsert({
              where: { userId: escrow.buyerId },
              update: { balance: { increment: escrow.amount } },
              create: { userId: escrow.buyerId, balance: escrow.amount }
            });
            await tx.transaction.create({
              data: {
                userId: escrow.buyerId,
                amount: escrow.amount,
                type: 'REFUND',
                status: 'COMPLETED',
                bidId: escrow.bidId,
                description: `Auction refund (${produce.title})`
              }
            });
            refundedUsers.push({
              userId: escrow.buyerId,
              amount: escrow.amount,
              bidId: escrow.bidId
            });
          }
        }

        await tx.produce.update({
          where: { id: produceId },
          data: {
            status: 'COMPLETED',
            winningBidId: null
          }
        });
      }

      const finalizedProduce = await tx.produce.findUnique({
        where: { id: produceId },
        include: {
          farmer: { select: { id: true, name: true } }
        }
      });

      return {
        alreadyFinalized: false,
        produce: finalizedProduce,
        highestBid,
        order: createdOrder,
        refundedUsers,
        sold: Boolean(highestBid)
      };
    }, { timeout: 15000 });
  }

  /**
   * Farmer explicitly accepts or rejects a bid's PENDING escrow.
   */
  async acceptOrRejectEscrow({ bidId, farmerId, accept }) {
    const bid = await prisma.bid.findUnique({
      where: { id: bidId },
      include: {
        produce: { include: { farmer: true } },
        bidder: true
      }
    });

    if (!bid) {
      throw new EscrowError('Bid not found', 404);
    }

    if (bid.produce.farmerId !== farmerId) {
      throw new EscrowError('Only the farmer can accept or reject this escrow', 403);
    }

    if (accept) {
      // Accept escrow -> finalize produce as SOLD if not already finalized
      const escrow = await prisma.escrowTransaction.findUnique({ where: { bidId } });
      if (!escrow) {
        throw new EscrowError('Escrow not found', 404);
      }
      if (escrow.status !== 'PENDING') {
        throw new EscrowError(`Escrow is already ${escrow.status}`, 400);
      }

      return prisma.$transaction(async (tx) => {
        const updated = await tx.escrowTransaction.updateMany({
          where: { id: escrow.id, status: 'PENDING' },
          data: { status: 'ACCEPTED', acceptedAt: new Date() }
        });

        if (updated.count === 0) {
          throw new EscrowError('Escrow was already processed', 409);
        }

        await tx.bid.update({
          where: { id: bidId },
          data: { status: 'WON' }
        });

        const otherBids = await tx.bid.findMany({
          where: {
            produceId: bid.produceId,
            id: { not: bidId },
            status: 'ACTIVE'
          }
        });

        const refundedUsers = await this._refundPendingEscrowsForBids(
          tx,
          otherBids.map((b) => ({ ...b, produceTitle: bid.produce.title })),
          'Another bid accepted refund',
          'LOST'
        );

        await tx.produce.update({
          where: { id: bid.produceId },
          data: {
            status: 'SOLD',
            winningBidId: bidId,
            currentBid: bid.amount
          }
        });

        const existingOrder = await tx.order.findUnique({ where: { bidId } });
        let order = existingOrder;
        if (!existingOrder) {
          order = await tx.order.create({
            data: {
              buyerId: bid.bidderId,
              farmerId: bid.produce.farmerId,
              produceId: bid.produceId,
              bidId,
              quantity: bid.quantity || bid.produce.quantity,
              amount: bid.amount,
              status: 'CONFIRMED',
              deliveryAddress: bid.bidder?.address || 'APMC Mandi Lot Pickup',
              expectedDeliveryDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
            }
          });
        }

        return { accepted: true, bid, order, refundedUsers };
      }, { timeout: 15000 });
    }

    // Reject escrow -> refund buyer
    return prisma.$transaction(async (tx) => {
      const escrow = await tx.escrowTransaction.findUnique({ where: { bidId } });
      if (!escrow) {
        throw new EscrowError('Escrow not found', 404);
      }

      const updated = await tx.escrowTransaction.updateMany({
        where: { id: escrow.id, status: 'PENDING' },
        data: { status: 'REJECTED', rejectedAt: new Date() }
      });

      if (updated.count === 0) {
        throw new EscrowError(`Escrow cannot be rejected (current status: ${escrow.status})`, 400);
      }

      await tx.wallet.upsert({
        where: { userId: escrow.buyerId },
        update: { balance: { increment: escrow.amount } },
        create: { userId: escrow.buyerId, balance: escrow.amount }
      });

      await tx.transaction.create({
        data: {
          userId: escrow.buyerId,
          amount: escrow.amount,
          type: 'REFUND',
          status: 'COMPLETED',
          bidId,
          description: `Bid rejected by farmer (${bid.produce.title})`
        }
      });

      await tx.bid.update({
        where: { id: bidId },
        data: { status: 'LOST', paymentStatus: 'REFUNDED' }
      });

      if (bid.produce.winningBidId === bidId) {
        await tx.produce.update({
          where: { id: bid.produceId },
          data: {
            winningBidId: null,
            currentBid: bid.produce.basePrice
          }
        });
      }

      return {
        accepted: false,
        bid,
        refundedUsers: [{ userId: escrow.buyerId, amount: escrow.amount, bidId }]
      };
    }, { timeout: 15000 });
  }

  /**
   * Update order status and perform Escrow Release (on DELIVERED) or Refund (on CANCELLED).
   */
  async updateOrderStatusWithEscrow({ orderId, actorId, actorRole, status, trackingNumber }) {
    const validStatuses = ['CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED'];
    if (!validStatuses.includes(status)) {
      throw new EscrowError(`Invalid order status: ${status}`, 400);
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          buyer: { select: { id: true, name: true } },
          farmer: { select: { id: true, name: true } },
          produce: { select: { id: true, title: true } }
        }
      });

      if (!order) {
        throw new EscrowError('Order not found', 404);
      }

      // Authorization checks
      if (actorRole === 'FARMER' && order.farmerId !== actorId) {
        throw new EscrowError('Unauthorized to update this order', 403);
      }
      if (actorRole === 'BUYER' && order.buyerId !== actorId) {
        throw new EscrowError('Unauthorized to update this order', 403);
      }

      // Enforce escrow-safe role permissions & state transitions
      if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
        throw new EscrowError(`Order is already ${order.status} and cannot be modified`, 400);
      }

      if (actorRole === 'FARMER') {
        if (status === 'DELIVERED') {
          throw new EscrowError('Only the buyer or admin can confirm delivery to release escrow funds', 403);
        }
        if (status === 'CANCELLED' && order.status === 'SHIPPED') {
          throw new EscrowError('Cannot cancel an order that has already shipped', 400);
        }
      }

      if (actorRole === 'BUYER') {
        if (status === 'SHIPPED') {
          throw new EscrowError('Only the farmer or admin can mark an order as shipped', 403);
        }
        if (status === 'CANCELLED' && order.status === 'SHIPPED') {
          throw new EscrowError('Cannot cancel an order after shipment', 400);
        }
      }

      // Atomic state transition check
      const claimed = await tx.order.updateMany({
        where: {
          id: orderId,
          status: order.status
        },
        data: {
          status,
          ...(trackingNumber !== undefined && trackingNumber !== '' && { trackingNumber }),
          ...(status === 'DELIVERED' && { deliveredAt: new Date() })
        }
      });

      if (claimed.count === 0) {
        throw new EscrowError('Order was modified concurrently. Please refresh and try again.', 409);
      }

      let escrowAction = null;
      const affectedUsers = [];

      if (status === 'DELIVERED') {
        const escrow = await tx.escrowTransaction.findUnique({
          where: { bidId: order.bidId }
        });

        if (escrow && ['PENDING', 'ACCEPTED'].includes(escrow.status)) {
          const released = await tx.escrowTransaction.updateMany({
            where: {
              id: escrow.id,
              status: { in: ['PENDING', 'ACCEPTED'] }
            },
            data: {
              status: 'RELEASED',
              releasedAt: new Date()
            }
          });

          if (released.count > 0) {
            await tx.wallet.upsert({
              where: { userId: order.farmerId },
              update: { balance: { increment: escrow.amount } },
              create: { userId: order.farmerId, balance: escrow.amount }
            });

            await tx.transaction.create({
              data: {
                userId: order.farmerId,
                amount: escrow.amount,
                type: 'SALES_REVENUE',
                status: 'COMPLETED',
                bidId: order.bidId,
                description: `Escrow released for ${order.produce?.title || 'Order'} (#${order.id.slice(-6)})`
              }
            });

            await tx.bid.update({
              where: { id: order.bidId },
              data: { paymentStatus: 'PAID' }
            });

            escrowAction = 'RELEASED';
            affectedUsers.push(order.farmerId, order.buyerId);
          }
        }
      } else if (status === 'CANCELLED') {
        const escrow = await tx.escrowTransaction.findUnique({
          where: { bidId: order.bidId }
        });

        if (escrow && ['PENDING', 'ACCEPTED'].includes(escrow.status)) {
          const refunded = await tx.escrowTransaction.updateMany({
            where: {
              id: escrow.id,
              status: { in: ['PENDING', 'ACCEPTED'] }
            },
            data: {
              status: 'REFUNDED',
              rejectedAt: new Date()
            }
          });

          if (refunded.count > 0) {
            await tx.wallet.upsert({
              where: { userId: order.buyerId },
              update: { balance: { increment: escrow.amount } },
              create: { userId: order.buyerId, balance: escrow.amount }
            });

            await tx.transaction.create({
              data: {
                userId: order.buyerId,
                amount: escrow.amount,
                type: 'REFUND',
                status: 'COMPLETED',
                bidId: order.bidId,
                description: `Order cancelled refund for ${order.produce?.title || 'Order'} (#${order.id.slice(-6)})`
              }
            });

            await tx.bid.update({
              where: { id: order.bidId },
              data: { status: 'CANCELLED', paymentStatus: 'REFUNDED' }
            });

            escrowAction = 'REFUNDED';
            affectedUsers.push(order.buyerId, order.farmerId);
          }
        }
      }

      const updatedOrder = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          buyer: { select: { id: true, name: true } },
          farmer: { select: { id: true, name: true } },
          produce: { select: { id: true, title: true } },
          bid: {
            select: {
              id: true,
              amount: true,
              escrowTransaction: {
                select: { id: true, status: true, amount: true, releasedAt: true, acceptedAt: true }
              }
            }
          }
        }
      });

      return {
        order: updatedOrder,
        escrowAction,
        affectedUsers
      };
    }, { timeout: 15000 });
  }

  /**
   * Refund all PENDING escrows belonging to one or more sessions (e.g. on cancel/dismiss/clear).
   */
  async refundPendingEscrowsForSessions(sessionIds, reason = 'Session cancelled refund') {
    if (!sessionIds || sessionIds.length === 0) return [];

    return prisma.$transaction(async (tx) => {
      const pendingEscrows = await tx.escrowTransaction.findMany({
        where: {
          sessionId: { in: sessionIds },
          status: 'PENDING'
        },
        include: {
          bid: {
            include: { produce: { select: { title: true } } }
          }
        }
      });

      const refundedUsers = [];
      for (const escrow of pendingEscrows) {
        const updated = await tx.escrowTransaction.updateMany({
          where: { id: escrow.id, status: 'PENDING' },
          data: { status: 'REFUNDED', rejectedAt: new Date() }
        });

        if (updated.count > 0) {
          await tx.wallet.upsert({
            where: { userId: escrow.buyerId },
            update: { balance: { increment: escrow.amount } },
            create: { userId: escrow.buyerId, balance: escrow.amount }
          });

          await tx.transaction.create({
            data: {
              userId: escrow.buyerId,
              amount: escrow.amount,
              type: 'REFUND',
              status: 'COMPLETED',
              bidId: escrow.bidId,
              description: `${reason} (${escrow.bid?.produce?.title || 'Session lot'})`
            }
          });

          if (escrow.bidId) {
            await tx.bid.updateMany({
              where: { id: escrow.bidId, status: 'ACTIVE' },
              data: { status: 'CANCELLED', paymentStatus: 'REFUNDED' }
            });
          }

          refundedUsers.push({
            userId: escrow.buyerId,
            amount: escrow.amount,
            bidId: escrow.bidId
          });
        }
      }

      return refundedUsers;
    }, { timeout: 15000 });
  }

  /**
   * Withdraw funds from available wallet balance.
   */
  async withdrawFromWallet({ userId, amount, accountDetails = 'Bank Account' }) {
    const parsedAmount = parseFloat(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new EscrowError('Valid withdrawal amount is required', 400);
    }

    return prisma.$transaction(async (tx) => {
      const deducted = await tx.wallet.updateMany({
        where: {
          userId,
          balance: { gte: parsedAmount }
        },
        data: {
          balance: { decrement: parsedAmount }
        }
      });

      if (deducted.count === 0) {
        const wallet = await tx.wallet.findUnique({ where: { userId } });
        const available = wallet?.balance || 0;
        throw new EscrowError(
          `Insufficient available balance. Available: ₹${available.toLocaleString('en-IN')}`,
          400
        );
      }

      const transaction = await tx.transaction.create({
        data: {
          userId,
          amount: parsedAmount,
          type: 'WITHDRAWAL',
          status: 'COMPLETED',
          description: `Wallet withdrawal to ${accountDetails}`
        }
      });

      const updatedWallet = await tx.wallet.findUnique({ where: { userId } });

      return {
        balance: updatedWallet?.balance || 0,
        transaction
      };
    }, { timeout: 15000 });
  }

  /**
   * Direct marketplace purchase:
   * 1. Validates produce is listed in marketplace (isMarketplace: true) and not SOLD or FINALIZING.
   * 2. Prevents self-buying (farmer cannot buy their own produce).
   * 3. Calculates final price (marketplacePrice || basePrice).
   * 4. Atomically deducts buyer's wallet.
   * 5. Atomically marks produce SOLD.
   * 6. Refunds any prior pending auction bids if applicable.
   * 7. Creates winning Bid with status 'WON' and paymentStatus 'PAID'.
   * 8. Creates EscrowTransaction with status 'ACCEPTED'.
   * 9. Creates confirmed Order with buyer delivery address.
   * 10. Creates BID_PAYMENT transaction ledger entry.
   * 11. Generates notifications for farmer and buyer.
   */
  async buyProduceFromMarketplace({ buyerId, produceId, deliveryAddress = null }) {
    return prisma.$transaction(async (tx) => {
      // 1. Fetch produce with farmer and active bids
      const produce = await tx.produce.findUnique({
        where: { id: produceId },
        include: {
          farmer: { select: { id: true, name: true, phone: true } },
          bids: {
            where: { status: 'ACTIVE' },
            include: { bidder: { select: { id: true, name: true } } }
          }
        }
      });

      if (!produce) {
        throw new EscrowError('Produce not found', 404);
      }

      if (!produce.isMarketplace) {
        throw new EscrowError('This produce is not listed for direct purchase in the marketplace', 400);
      }

      if (produce.status === 'SOLD') {
        throw new EscrowError('This produce has already been sold', 400);
      }

      if (produce.status === 'FINALIZING') {
        throw new EscrowError('This produce is currently being processed in an auction or checkout', 400);
      }

      if (produce.farmerId === buyerId) {
        throw new EscrowError('You cannot buy your own produce', 400);
      }

      // Atomically claim produce status to avoid race condition between two concurrent buyers
      const claimed = await tx.produce.updateMany({
        where: {
          id: produceId,
          isMarketplace: true,
          status: { notIn: ['SOLD', 'FINALIZING'] }
        },
        data: {
          status: 'FINALIZING'
        }
      });

      if (claimed.count === 0) {
        throw new EscrowError('This produce is no longer available', 400);
      }

      const purchasePrice = produce.marketplacePrice != null && produce.marketplacePrice > 0
        ? produce.marketplacePrice
        : produce.basePrice;

      // Deduct buyer wallet atomically
      const deducted = await tx.wallet.updateMany({
        where: {
          userId: buyerId,
          balance: { gte: purchasePrice }
        },
        data: {
          balance: { decrement: purchasePrice }
        }
      });

      if (deducted.count === 0) {
        // Rollback status claim before throwing
        await tx.produce.update({
          where: { id: produceId },
          data: { status: produce.status }
        });
        const wallet = await tx.wallet.findUnique({ where: { userId: buyerId } });
        const available = wallet?.balance || 0;
        throw new EscrowError(
          `Insufficient wallet balance. Total required: ₹${purchasePrice.toLocaleString('en-IN')}, available balance: ₹${available.toLocaleString('en-IN')}. Please top up your wallet.`,
          400
        );
      }

      // Refund any active auction bids if this produce had an open auction
      let refundedUsers = [];
      const pendingBids = produce.bids.map((b) => ({
        ...b,
        produceTitle: produce.title
      }));
      if (pendingBids.length > 0) {
        refundedUsers = await this._refundPendingEscrowsForBids(
          tx,
          pendingBids,
          'Produce sold directly in marketplace',
          'CANCELLED'
        );
      }

      // Create synthetic winning Bid
      const winningBid = await tx.bid.create({
        data: {
          amount: purchasePrice,
          quantity: produce.quantity,
          bidderId: buyerId,
          produceId: produce.id,
          status: 'WON',
          paymentStatus: 'PAID'
        }
      });

      // Create accepted EscrowTransaction
      const escrow = await tx.escrowTransaction.create({
        data: {
          bidId: winningBid.id,
          amount: purchasePrice,
          farmerId: produce.farmerId,
          buyerId: buyerId,
          sessionId: produce.sessionId || null,
          status: 'ACCEPTED',
          acceptedAt: new Date()
        }
      });

      // Create ledger transaction
      await tx.transaction.create({
        data: {
          userId: buyerId,
          amount: purchasePrice,
          type: 'BID_PAYMENT',
          status: 'COMPLETED',
          bidId: winningBid.id,
          description: `Direct marketplace purchase of ${produce.title} (Escrow locked)`
        }
      });

      // Mark produce as SOLD
      const updatedProduce = await tx.produce.update({
        where: { id: produceId },
        data: {
          status: 'SOLD',
          winningBidId: winningBid.id,
          currentBid: purchasePrice
        }
      });

      // Fetch buyer details for delivery address
      const buyer = await tx.user.findUnique({
        where: { id: buyerId },
        select: { id: true, name: true, address: true, phone: true }
      });

      const finalAddress = deliveryAddress?.trim() || buyer?.address || produce.pickupLocation || 'Direct Mandi Delivery / Pickup';

      // Create confirmed Order
      const order = await tx.order.create({
        data: {
          buyerId,
          farmerId: produce.farmerId,
          produceId: produce.id,
          bidId: winningBid.id,
          quantity: produce.quantity,
          amount: purchasePrice,
          status: 'CONFIRMED',
          deliveryAddress: finalAddress,
          expectedDeliveryDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
        }
      });

      // Create notifications
      await tx.notification.createMany({
        data: [
          {
            userId: produce.farmerId,
            title: 'Produce Sold in Marketplace! 🎉',
            body: `Your produce "${produce.title}" was directly purchased by ${buyer?.name || 'a buyer'} for ₹${purchasePrice.toLocaleString('en-IN')}. Funds are held securely in escrow.`,
            type: 'ORDER_UPDATE',
            data: JSON.stringify({ orderId: order.id, produceId: produce.id, amount: purchasePrice })
          },
          {
            userId: buyerId,
            title: 'Marketplace Purchase Confirmed! 🛡️',
            body: `You purchased "${produce.title}" for ₹${purchasePrice.toLocaleString('en-IN')}. Payment is held safely in escrow until you confirm delivery.`,
            type: 'ORDER_UPDATE',
            data: JSON.stringify({ orderId: order.id, produceId: produce.id, amount: purchasePrice })
          }
        ]
      });

      const updatedBuyerWallet = await tx.wallet.findUnique({ where: { userId: buyerId } });

      return {
        success: true,
        produce: updatedProduce,
        order,
        escrow,
        bid: winningBid,
        refundedUsers,
        buyerWalletBalance: updatedBuyerWallet?.balance || 0,
        purchasePrice,
        farmerId: produce.farmerId
      };
    }, { timeout: 20000 });
  }
}

module.exports = new EscrowService();
module.exports.EscrowError = EscrowError;
