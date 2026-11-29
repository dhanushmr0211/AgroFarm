require('dotenv').config();
const express = require('express');
const http = require('http');
const prisma = require('./src/config/database');
const escrowService = require('./src/services/escrowService');
const marketplaceRoutes = require('./src/routes/marketplace');

let passedTests = 0;
let failedTests = 0;

function assert(condition, testName) {
  if (condition) {
    console.log(`  ✅ PASS: ${testName}`);
    passedTests++;
  } else {
    console.error(`  ❌ FAIL: ${testName}`);
    failedTests++;
  }
}

async function run() {
  console.log('🌱 Starting Integrated Marketplace & Escrow E2E Test Suite...\n');

  try {
    // 1. Setup Test Users
    console.log('📦 Step 1: Setting up test Farmer and Buyer...');
    const testFarmerEmail = `farmer_mkt_${Date.now()}@example.com`;
    const testBuyerEmail = `buyer_mkt_${Date.now()}@example.com`;
    const testOtherBuyerEmail = `other_buyer_mkt_${Date.now()}@example.com`;

    const farmer = await prisma.user.create({
      data: {
        email: testFarmerEmail,
        password: 'hash',
        name: 'Mkt Test Farmer',
        role: 'FARMER',
        wallet: { create: { balance: 0 } }
      },
      include: { wallet: true }
    });

    const buyer = await prisma.user.create({
      data: {
        email: testBuyerEmail,
        password: 'hash',
        name: 'Mkt Test Buyer',
        role: 'BUYER',
        address: '123 Market St, Bengaluru',
        wallet: { create: { balance: 100 } } // Low initial balance to test insufficient funds
      },
      include: { wallet: true }
    });

    const otherBuyer = await prisma.user.create({
      data: {
        email: testOtherBuyerEmail,
        password: 'hash',
        name: 'Mkt Auction Competitor',
        role: 'BUYER',
        wallet: { create: { balance: 50000 } }
      },
      include: { wallet: true }
    });

    assert(farmer.id && buyer.id, 'Farmer and Buyer created with wallets');

    // 2. Farmer Creates Produce with isMarketplace = true
    console.log('\n📦 Step 2: Farmer creates produce with Marketplace enabled...');
    const produce = await prisma.produce.create({
      data: {
        title: 'Premium Organic Alphonso Mangoes',
        description: 'Fresh farm-picked Alphonso mangoes, export grade.',
        category: 'FRUITS',
        variety: 'Alphonso',
        quantity: 100,
        unit: 'kg',
        basePrice: 5000,
        marketplacePrice: 5500,
        isMarketplace: true,
        marketplaceListedAt: new Date(),
        grade: 'Grade A',
        farmerId: farmer.id,
        auctionStartTime: new Date(Date.now() - 1000 * 60), // LIVE
        auctionEndTime: new Date(Date.now() + 1000 * 60 * 60),
        status: 'LIVE'
      }
    });

    assert(produce.isMarketplace === true, 'Produce has isMarketplace = true');
    assert(produce.marketplacePrice === 5500, 'Produce has correct marketplacePrice');

    // 2b. Verify HTTP Marketplace GET endpoints against Prisma DB
    console.log('\n📦 Step 2b: Verifying HTTP GET /api/marketplace and GET /api/marketplace/:id...');
    const app = express();
    app.use(express.json());
    app.use('/api/marketplace', marketplaceRoutes);
    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, resolve));
    try {
      const port = srv.address().port;
      const listRes = await fetch(`http://127.0.0.1:${port}/api/marketplace?limit=50`);
      const listJson = await listRes.json();
      assert(listRes.status === 200 && listJson.success === true, 'GET /api/marketplace?limit=50 returns HTTP 200');
      assert(Array.isArray(listJson.data) && listJson.data.some((p) => p.id === produce.id), 'Marketplace GET list includes test produce');

      const detailRes = await fetch(`http://127.0.0.1:${port}/api/marketplace/${produce.id}`);
      const detailJson = await detailRes.json();
      assert(detailRes.status === 200 && detailJson.success === true, 'GET /api/marketplace/:id returns HTTP 200');
      assert(detailJson.data?.farmer?.id === farmer.id, 'Marketplace GET detail includes valid farmer fields');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 3. Buyer places an active bid in live auction first (to test auto-refund on direct marketplace purchase)
    console.log('\n📦 Step 3: Competitor places live auction bid (locked into escrow)...');
    const bidResult = await escrowService.placeBidWithEscrow({
      bidderId: otherBuyer.id,
      produceId: produce.id,
      amount: 5200,
      quantity: 100
    });
    assert(bidResult.bid && bidResult.escrow, 'Competitor bid placed and escrow locked');

    const otherBuyerWalletBefore = await prisma.wallet.findUnique({ where: { userId: otherBuyer.id } });
    assert(otherBuyerWalletBefore.balance === 50000 - 5200, 'Competitor wallet balance deducted by 5200');

    // 4. Test Insufficient Funds on Direct Purchase
    console.log('\n📦 Step 4: Buyer attempts direct purchase with insufficient wallet balance...');
    let insufficientRejected = false;
    try {
      await escrowService.buyProduceFromMarketplace({
        buyerId: buyer.id,
        produceId: produce.id,
        deliveryAddress: '123 Market St, Bengaluru'
      });
    } catch (err) {
      insufficientRejected = true;
      assert(err.message.includes('Insufficient wallet balance'), `Correctly rejected: ${err.message}`);
    }
    assert(insufficientRejected, 'Direct purchase blocked due to insufficient wallet balance');

    // 5. Farmer cannot buy their own produce
    console.log('\n📦 Step 5: Farmer attempts to buy own produce...');
    let selfBuyBlocked = false;
    try {
      await escrowService.buyProduceFromMarketplace({
        buyerId: farmer.id,
        produceId: produce.id
      });
    } catch (err) {
      selfBuyBlocked = true;
      assert(err.message.includes('You cannot buy your own produce'), `Self-buy blocked: ${err.message}`);
    }
    assert(selfBuyBlocked, 'Farmer self-buy strictly prohibited');

    // 6. Top up Buyer Wallet and Execute Direct Marketplace Purchase
    console.log('\n📦 Step 6: Top up buyer wallet and execute direct purchase...');
    await prisma.wallet.update({
      where: { userId: buyer.id },
      data: { balance: 20000 }
    });

    const buyResult = await escrowService.buyProduceFromMarketplace({
      buyerId: buyer.id,
      produceId: produce.id,
      deliveryAddress: 'Door 4B, Agro Tower, MG Road, Bengaluru'
    });

    assert(buyResult.success === true, 'Direct purchase completed successfully');
    assert(buyResult.purchasePrice === 5500, 'Purchased at marketplace price (5500)');
    assert(buyResult.produce.status === 'SOLD', 'Produce status atomically marked SOLD');
    assert(buyResult.order && buyResult.order.status === 'CONFIRMED', 'Confirmed Order created');
    assert(buyResult.escrow && buyResult.escrow.status === 'ACCEPTED', 'EscrowTransaction created with ACCEPTED status');

    // 7. Verify Buyer Wallet Deduction & Ledger
    console.log('\n📦 Step 7: Verify buyer ledger and wallet balance...');
    const buyerWalletAfter = await prisma.wallet.findUnique({ where: { userId: buyer.id } });
    assert(buyerWalletAfter.balance === 20000 - 5500, `Buyer wallet deducted: remaining ₹${buyerWalletAfter.balance}`);

    const ledgerTx = await prisma.transaction.findFirst({
      where: { userId: buyer.id, amount: 5500 }
    });
    assert(ledgerTx && ledgerTx.type === 'BID_PAYMENT', 'BID_PAYMENT transaction ledger created');

    // 8. Verify Prior Auction Bids Auto-Refunded
    console.log('\n📦 Step 8: Verify competitor auction bids were refunded upon direct buy...');
    const otherBuyerWalletAfter = await prisma.wallet.findUnique({ where: { userId: otherBuyer.id } });
    assert(otherBuyerWalletAfter.balance === 50000, `Competitor wallet fully refunded: ₹${otherBuyerWalletAfter.balance}`);

    // 9. Verify Produce Cannot Be Purchased Again or Bid On
    console.log('\n📦 Step 9: Verify sold produce cannot be double-purchased or bid on...');
    let secondBuyRejected = false;
    try {
      await escrowService.buyProduceFromMarketplace({
        buyerId: otherBuyer.id,
        produceId: produce.id
      });
    } catch (err) {
      secondBuyRejected = true;
      assert(err.message.includes('sold') || err.message.includes('not available'), `Second purchase blocked: ${err.message}`);
    }
    assert(secondBuyRejected, 'Sold produce cannot be purchased again');

    let bidOnSoldRejected = false;
    try {
      await escrowService.placeBidWithEscrow({
        bidderId: otherBuyer.id,
        produceId: produce.id,
        amount: 6000,
        quantity: 100
      });
    } catch (err) {
      bidOnSoldRejected = true;
      assert(err.message.includes('not currently live'), `Bidding on sold produce blocked: ${err.message}`);
    }
    assert(bidOnSoldRejected, 'Bidding on sold produce blocked');

    // 10. Complete Delivery and Release Escrow to Farmer
    console.log('\n📦 Step 10: Complete order delivery and verify escrow release to farmer...');
    const deliveryResult = await escrowService.updateOrderStatusWithEscrow({
      orderId: buyResult.order.id,
      status: 'DELIVERED',
      actorId: buyer.id,
      actorRole: 'BUYER'
    });

    assert(deliveryResult.order.status === 'DELIVERED', 'Order status marked DELIVERED');
    assert(deliveryResult.escrowAction === 'RELEASED', 'Escrow status transitioned to RELEASED');

    const farmerWallet = await prisma.wallet.findUnique({ where: { userId: farmer.id } });
    assert(farmerWallet.balance === 5500, `Farmer received ₹${farmerWallet.balance} payout upon delivery verification`);

    // Clean up test data
    console.log('\n🧹 Cleaning up test data...');
    await prisma.notification.deleteMany({ where: { userId: { in: [farmer.id, buyer.id, otherBuyer.id] } } });
    await prisma.transaction.deleteMany({ where: { userId: { in: [farmer.id, buyer.id, otherBuyer.id] } } });
    await prisma.order.deleteMany({ where: { produceId: produce.id } });
    await prisma.escrowTransaction.deleteMany({ where: { farmerId: farmer.id } });
    await prisma.bidHistory.deleteMany({ where: { bid: { produceId: produce.id } } });
    await prisma.bid.deleteMany({ where: { produceId: produce.id } });
    await prisma.produce.delete({ where: { id: produce.id } });
    await prisma.wallet.deleteMany({ where: { userId: { in: [farmer.id, buyer.id, otherBuyer.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [farmer.id, buyer.id, otherBuyer.id] } } });

    console.log('\n=======================================');
    console.log(`📊 RESULTS: ${passedTests} passed, ${failedTests} failed`);
    console.log('=======================================\n');

    if (failedTests > 0) {
      process.exit(1);
    } else {
      process.exit(0);
    }
  } catch (error) {
    console.error('💥 Test suite crashed:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

run();
