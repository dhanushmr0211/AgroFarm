import React, { useState, useEffect } from 'react';
import { useAuth } from '../contexts/AuthContext';
import api from '../api';
import { connectSocket, getSocket } from '../lib/socket';
import { CreditCard, Plus, ArrowDownLeft, ArrowUpRight, Clock, CheckCircle, Lock, ShieldCheck, Download, ExternalLink, AlertCircle, RefreshCw } from 'lucide-react';
import { toast } from 'react-hot-toast';

// Dynamically load Razorpay script only when needed
const loadRazorpayScript = () => {
  return new Promise((resolve) => {
    if (window.Razorpay) {
      resolve(true);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
};

const Wallet = () => {
  const { user } = useAuth();
  const [activeTab, setActiveTab] = useState('overview');
  const [showAddFundsModal, setShowAddFundsModal] = useState(false);
  const [showWithdrawModal, setShowWithdrawModal] = useState(false);
  const [addAmount, setAddAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [bankDetails, setBankDetails] = useState('');
  const [submittingWithdraw, setSubmittingWithdraw] = useState(false);

  // Real wallet data from API
  const [walletBalance, setWalletBalance] = useState(0);
  const [escrowBalance, setEscrowBalance] = useState(0);
  const [loading, setLoading] = useState(true);

  const [escrowTransactions, setEscrowTransactions] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [includeAllEscrow, setIncludeAllEscrow] = useState(false);

  useEffect(() => {
    fetchWalletData();

    // Listen to real-time wallet and escrow updates via socket
    const token = localStorage.getItem('token');
    const socket = connectSocket(() => token);

    function onWalletUpdated(data) {
      if (data && typeof data.balance === 'number') {
        setWalletBalance(data.balance);
        setEscrowBalance(data.escrowBalance || 0);
      }
      fetchWalletData(true);
    }

    socket.on('wallet_updated', onWalletUpdated);

    return () => {
      socket.off('wallet_updated', onWalletUpdated);
    };
  }, [includeAllEscrow]);

  const fetchWalletData = async (silent = false) => {
    try {
      if (!silent) setLoading(true);

      const [walletRes, txRes, escrowRes] = await Promise.all([
        api.get('/wallet'),
        api.get('/wallet/transactions?limit=50'),
        api.get(`/wallet/escrow?includeHistory=${includeAllEscrow ? 'true' : 'false'}`)
      ]);

      if (walletRes.success && walletRes.data) {
        setWalletBalance(walletRes.data.balance || 0);
        setEscrowBalance(walletRes.data.escrowBalance || 0);
      }

      if (txRes.success) {
        setTransactions(txRes.data || []);
      }

      if (escrowRes.success) {
        setEscrowTransactions(escrowRes.data || []);
      }

    } catch (error) {
      console.error('Failed to fetch wallet data:', error);
      if (!silent) toast.error('Failed to load wallet information');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const handleAddFunds = async () => {
    const parsed = parseInt(addAmount);
    if (!parsed || parsed < 100) {
      toast.error('Minimum deposit amount is ₹100');
      return;
    }

    try {
      const scriptLoaded = await loadRazorpayScript();
      if (!scriptLoaded) {
        toast.error('Failed to load payment gateway. Please check your connection.');
        return;
      }

      // Create Razorpay order on backend
      const orderResponse = await api.post('/payments/create-order', {
        amount: parsed,
        currency: 'INR',
        receipt: `wallet_topup_${Date.now()}`
      });

      if (!orderResponse.success || !orderResponse.data) {
        throw new Error(orderResponse.message || 'Failed to create payment order');
      }

      const { data: order } = orderResponse;

      const handlePaymentVerification = async (response) => {
        try {
          const verifyResponse = await api.post('/payments/verify', {
            razorpay_order_id: response.razorpay_order_id,
            razorpay_payment_id: response.razorpay_payment_id,
            razorpay_signature: response.razorpay_signature,
            type: 'WALLET_TOPUP',
            amount: order.amount
          });

          if (verifyResponse.success) {
            toast.success('Payment verified! Your wallet has been credited.');
            setShowAddFundsModal(false);
            setAddAmount('');
            fetchWalletData();
          } else {
            toast.error(verifyResponse.message || 'Payment verification failed');
          }
        } catch (error) {
          console.error('Payment verification error:', error);
          toast.error(error.response?.data?.message || 'Payment verification failed.');
        }
      };

      const razorpayKey = import.meta.env.VITE_RAZORPAY_KEY_ID || 'rzp_test_mock';
      const isTestMode = razorpayKey.startsWith('rzp_test_');

      const options = {
        key: razorpayKey,
        amount: order.amount,
        currency: order.currency,
        name: 'Farmer Bidding Platform',
        description: 'Wallet Top-up',
        order_id: order.id,
        handler: handlePaymentVerification,
        prefill: {
          name: user?.name || '',
          email: user?.email || '',
          contact: user?.phone || ''
        },
        ...(isTestMode && {
          config: {
            display: {
              blocks: {
                upi_collect: {
                  name: 'Enter Test UPI ID (e.g. success@razorpay)',
                  instruments: [
                    { method: 'upi', flows: ['collect'] }
                  ]
                },
                other_methods: {
                  name: 'Cards, Netbanking & Wallets',
                  instruments: [
                    { method: 'card' },
                    { method: 'netbanking' },
                    { method: 'wallet' }
                  ]
                }
              },
              sequence: ['block.upi_collect', 'block.other_methods'],
              preferences: {
                show_default_blocks: false
              }
            }
          }
        }),
        theme: {
          color: '#16a34a'
        },
        modal: {
          ondismiss: function () {
            console.log('Payment modal closed');
          }
        }
      };

      const razorpay = new window.Razorpay(options);
      razorpay.on('payment.failed', function (response) {
        console.error('Razorpay payment failed:', response?.error);
        const reason = response?.error?.description || 'Payment failed';
        toast.error(
          isTestMode
            ? `${reason}. In Razorpay Test Mode, use UPI ID "success@razorpay" or Netbanking/Card.`
            : reason
        );
      });
      razorpay.open();

    } catch (error) {
      console.error('Add funds error:', error);
      toast.error(error.response?.data?.message || error.message || 'Failed to initiate payment.');
    }
  };

  const handleWithdraw = async (e) => {
    e.preventDefault();
    const parsed = parseFloat(withdrawAmount);
    if (!parsed || parsed <= 0) {
      toast.error('Please enter a valid withdrawal amount');
      return;
    }
    if (parsed > walletBalance) {
      toast.error(`Cannot withdraw more than available balance (₹${walletBalance.toLocaleString('en-IN')})`);
      return;
    }

    try {
      setSubmittingWithdraw(true);
      const res = await api.post('/wallet/withdraw', {
        amount: parsed,
        accountDetails: bankDetails || 'Verified Bank Account'
      });
      toast.success(res.message || 'Withdrawal completed successfully!');
      setShowWithdrawModal(false);
      setWithdrawAmount('');
      setBankDetails('');
      fetchWalletData();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to process withdrawal');
    } finally {
      setSubmittingWithdraw(false);
    }
  };

  const getTransactionIcon = (type, rawType) => {
    if (rawType === 'REFUND') return <ArrowDownLeft className="text-emerald-500" size={20} />;
    if (rawType === 'SALES_REVENUE') return <ArrowDownLeft className="text-emerald-600 font-bold" size={20} />;
    if (rawType === 'WITHDRAWAL') return <ArrowUpRight className="text-amber-600" size={20} />;
    if (rawType === 'BID_PAYMENT') return <Lock className="text-blue-500" size={18} />;
    switch (type) {
      case 'credit':
        return <ArrowDownLeft className="text-emerald-500" size={20} />;
      case 'debit':
        return <ArrowUpRight className="text-rose-500" size={20} />;
      default:
        return <CreditCard className="text-gray-500" size={20} />;
    }
  };

  const getStatusBadge = (status) => {
    const badges = {
      completed: 'bg-green-100 text-green-800 border border-green-200',
      pending: 'bg-yellow-100 text-yellow-800 border border-yellow-200',
      failed: 'bg-red-100 text-red-800 border border-red-200'
    };
    return badges[status] || 'bg-gray-100 text-gray-800';
  };

  const getEscrowBadge = (status) => {
    const badges = {
      PENDING: 'bg-amber-100 text-amber-800 border border-amber-300 font-bold',
      ACCEPTED: 'bg-blue-100 text-blue-800 border border-blue-300 font-bold',
      RELEASED: 'bg-emerald-100 text-emerald-800 border border-emerald-300 font-bold',
      REFUNDED: 'bg-purple-100 text-purple-800 border border-purple-300 font-bold',
      REJECTED: 'bg-gray-100 text-gray-700 border border-gray-300'
    };
    return badges[status] || 'bg-gray-100 text-gray-800';
  };

  return (
    <div className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="mb-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 flex items-center gap-3">
              <span>💳</span> Digital Wallet & Escrow
            </h1>
            <p className="text-gray-600 mt-1">
              End-to-end escrow protection: funds are locked during bidding and securely settled upon delivery confirmation.
            </p>
          </div>
          <button
            onClick={() => fetchWalletData()}
            className="self-start sm:self-auto inline-flex items-center gap-2 px-3.5 py-2 bg-white hover:bg-gray-100 text-gray-700 text-sm font-medium rounded-lg border border-gray-300 shadow-sm transition"
          >
            <RefreshCw className="h-4 w-4 text-gray-500" />
            <span>Refresh</span>
          </button>
        </div>

        {/* Wallet Balance Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
          {/* Card 1: Available Balance */}
          <div className="bg-gradient-to-r from-emerald-600 to-green-700 text-white p-6 rounded-2xl shadow-lg relative overflow-hidden">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-emerald-100 text-sm font-medium">Available Balance</p>
                <p className="text-3xl font-black mt-1">₹{walletBalance.toLocaleString('en-IN')}</p>
                <p className="text-xs text-emerald-200 mt-1">Ready for bidding or withdrawal</p>
              </div>
              <CreditCard size={44} className="text-emerald-200 opacity-80" />
            </div>
            <div className="mt-5 flex items-center gap-2">
              <button
                onClick={() => setShowAddFundsModal(true)}
                className="bg-white text-emerald-700 px-4 py-2 rounded-xl hover:bg-emerald-50 transition font-bold text-sm shadow"
              >
                + Add Funds
              </button>
              {walletBalance > 0 && (
                <button
                  onClick={() => setShowWithdrawModal(true)}
                  className="bg-emerald-800/80 hover:bg-emerald-800 text-white px-3.5 py-2 rounded-xl transition font-medium text-sm border border-emerald-400/30"
                >
                  Withdraw
                </button>
              )}
            </div>
          </div>

          {/* Card 2: Escrow Balance */}
          <div className="bg-gradient-to-r from-amber-500 to-yellow-600 text-white p-6 rounded-2xl shadow-lg relative overflow-hidden">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-amber-100 text-sm font-medium">
                  {user?.role === 'FARMER' ? 'Expected Earnings (Escrow)' : 'Locked in Escrow'}
                </p>
                <p className="text-3xl font-black mt-1">₹{escrowBalance.toLocaleString('en-IN')}</p>
                <p className="text-xs text-amber-100 mt-1">
                  {user?.role === 'FARMER'
                    ? 'Released to your wallet on delivery confirmation'
                    : 'Safely locked for active/won lots'}
                </p>
              </div>
              <Lock size={44} className="text-amber-200 opacity-80" />
            </div>
            <div className="mt-5">
              <button
                onClick={() => setActiveTab('escrow')}
                className="bg-white/20 hover:bg-white/30 text-white px-3.5 py-2 rounded-xl transition font-medium text-xs backdrop-blur-sm"
              >
                View {escrowTransactions.length} Escrow Record{escrowTransactions.length === 1 ? '' : 's'} →
              </button>
            </div>
          </div>

          {/* Card 3: Total Transactions */}
          <div className="bg-gradient-to-r from-blue-600 to-indigo-700 text-white p-6 rounded-2xl shadow-lg relative overflow-hidden">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-blue-100 text-sm font-medium">Total Ledger Records</p>
                <p className="text-3xl font-black mt-1">{transactions.length}</p>
                <p className="text-xs text-blue-200 mt-1">Verified on AgroFarm Ledger</p>
              </div>
              <ShieldCheck size={44} className="text-blue-200 opacity-80" />
            </div>
            <div className="mt-5 flex items-center gap-1.5 text-xs text-blue-100">
              <CheckCircle size={14} className="text-blue-300" />
              <span>Full audit trail of locks, refunds & releases</span>
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden">
          <div className="border-b border-gray-200">
            <nav className="-mb-px flex">
              <button
                onClick={() => setActiveTab('overview')}
                className={`py-4 px-6 text-sm font-bold border-b-2 transition ${
                  activeTab === 'overview'
                    ? 'border-emerald-500 text-emerald-600 bg-emerald-50/50'
                    : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
              >
                Overview
              </button>
              <button
                onClick={() => setActiveTab('escrow')}
                className={`py-4 px-6 text-sm font-bold border-b-2 transition flex items-center gap-2 ${
                  activeTab === 'escrow'
                    ? 'border-emerald-500 text-emerald-600 bg-emerald-50/50'
                    : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
              >
                <span>Escrow Funds</span>
                {escrowBalance > 0 && (
                  <span className="px-2 py-0.5 text-xs rounded-full bg-amber-100 text-amber-800 font-black">
                    ₹{escrowBalance.toLocaleString('en-IN')}
                  </span>
                )}
              </button>
              <button
                onClick={() => setActiveTab('transactions')}
                className={`py-4 px-6 text-sm font-bold border-b-2 transition ${
                  activeTab === 'transactions'
                    ? 'border-emerald-500 text-emerald-600 bg-emerald-50/50'
                    : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
              >
                All Ledger Transactions
              </button>
            </nav>
          </div>

          <div className="p-6">
            {/* OVERVIEW TAB */}
            {activeTab === 'overview' && (
              <div>
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-lg font-bold text-gray-900">Recent Transactions</h3>
                  {transactions.length > 5 && (
                    <button
                      onClick={() => setActiveTab('transactions')}
                      className="text-xs font-semibold text-emerald-600 hover:text-emerald-800"
                    >
                      View all ({transactions.length}) →
                    </button>
                  )}
                </div>
                {transactions.length === 0 ? (
                  <div className="text-center py-10 text-gray-400">
                    <CreditCard className="mx-auto h-12 w-12 text-gray-300 mb-2" />
                    <p className="font-medium text-gray-600">No transactions yet</p>
                    <p className="text-xs text-gray-400 mt-1">Add funds to start bidding with secure escrow protection</p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {transactions.slice(0, 5).map((transaction) => (
                      <div key={transaction.id} className="flex items-center justify-between p-4 bg-gray-50 hover:bg-gray-100/80 rounded-xl transition">
                        <div className="flex items-center space-x-3.5 min-w-0">
                          <div className="p-2.5 bg-white rounded-xl border border-gray-200 flex-shrink-0 shadow-sm">
                            {getTransactionIcon(transaction.type, transaction.rawType)}
                          </div>
                          <div className="min-w-0">
                            <p className="font-bold text-gray-900 text-sm truncate">{transaction.description}</p>
                            <p className="text-xs text-gray-500 mt-0.5">{transaction.date} at {transaction.time}</p>
                          </div>
                        </div>
                        <div className="text-right flex-shrink-0 ml-4">
                          <p className={`font-black text-base ${
                            transaction.type === 'credit' ? 'text-emerald-600' : 'text-rose-600'
                          }`}>
                            {transaction.type === 'credit' ? '+' : '-'}₹{transaction.amount.toLocaleString('en-IN')}
                          </p>
                          <span className={`inline-flex px-2 py-0.5 text-[10px] font-bold rounded-full uppercase mt-1 ${getStatusBadge(transaction.status)}`}>
                            {transaction.status}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* ESCROW FUNDS TAB */}
            {activeTab === 'escrow' && (
              <div>
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
                  <div>
                    <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                      <Lock className="h-5 w-5 text-amber-500" /> Funds in Escrow
                    </h3>
                    <p className="text-xs text-gray-600 mt-1">
                      Funds are held securely by AgroFarm and released to the farmer upon delivery confirmation, or automatically refunded if outbid or cancelled.
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-xs font-semibold text-gray-700 cursor-pointer select-none self-start sm:self-auto bg-gray-50 border border-gray-200 px-3 py-1.5 rounded-lg">
                    <input
                      type="checkbox"
                      checked={includeAllEscrow}
                      onChange={(e) => setIncludeAllEscrow(e.target.checked)}
                      className="rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    <span>Include Settled / History</span>
                  </label>
                </div>

                {escrowTransactions.length === 0 ? (
                  <div className="text-center py-12 border-2 border-dashed border-gray-200 rounded-2xl">
                    <Clock className="mx-auto h-12 w-12 text-gray-300 mb-3" />
                    <p className="text-gray-700 font-bold">No active escrow transactions</p>
                    <p className="text-xs text-gray-400 mt-1 max-w-sm mx-auto">
                      When you place bids in auctions or sessions, your funds are safely locked in escrow and shown here.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {escrowTransactions.map((escrow) => (
                      <div
                        key={escrow.id}
                        className={`border rounded-xl p-4 transition ${
                          escrow.status === 'RELEASED'
                            ? 'bg-emerald-50/50 border-emerald-200'
                            : escrow.status === 'REFUNDED'
                              ? 'bg-purple-50/40 border-purple-200'
                              : 'bg-amber-50/60 border-amber-200 shadow-sm'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h4 className="font-bold text-gray-900 text-sm">{escrow.description}</h4>
                              <span className={`text-[10px] px-2.5 py-0.5 rounded-full uppercase ${getEscrowBadge(escrow.status)}`}>
                                {escrow.status}
                              </span>
                              {escrow.orderId && (
                                <span className="text-[10px] bg-blue-100 text-blue-800 font-semibold px-2 py-0.5 rounded-full border border-blue-200">
                                  Order #{escrow.orderId.slice(-6)} ({escrow.orderStatus || 'CONFIRMED'})
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-4 text-xs text-gray-500 mt-1.5 flex-wrap">
                              <span>Farmer: <strong className="text-gray-700">{escrow.farmer || 'Unknown'}</strong></span>
                              <span>Buyer: <strong className="text-gray-700">{escrow.buyer || 'Unknown'}</strong></span>
                              <span>Date: {escrow.date}</span>
                              {escrow.trackingNumber && (
                                <span className="text-blue-700 font-medium">Tracking: {escrow.trackingNumber}</span>
                              )}
                            </div>
                            <p className="text-xs text-amber-800 mt-1 font-medium">
                              Stage: {escrow.expectedRelease}
                            </p>
                          </div>
                          <div className="text-left sm:text-right flex-shrink-0">
                            <p className="text-2xl font-black text-amber-700">₹{escrow.amount.toLocaleString('en-IN')}</p>
                            <p className="text-[10px] text-gray-400 mt-0.5">Escrow ID: #{escrow.id.slice(-8)}</p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TRANSACTIONS TAB */}
            {activeTab === 'transactions' && (
              <div>
                <h3 className="text-lg font-bold text-gray-900 mb-4">Complete Ledger History</h3>
                {transactions.length === 0 ? (
                  <div className="text-center py-10 text-gray-400">No transactions found.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-gray-200">
                      <thead className="bg-gray-50">
                        <tr>
                          <th className="px-6 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">
                            Transaction
                          </th>
                          <th className="px-6 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">
                            Date & Time
                          </th>
                          <th className="px-6 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">
                            Amount
                          </th>
                          <th className="px-6 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">
                            Status
                          </th>
                        </tr>
                      </thead>
                      <tbody className="bg-white divide-y divide-gray-200">
                        {transactions.map((transaction) => (
                          <tr key={transaction.id} className="hover:bg-gray-50 transition">
                            <td className="px-6 py-4 whitespace-nowrap">
                              <div className="flex items-center">
                                <div className="p-2 bg-gray-50 rounded-lg border border-gray-200 mr-3 flex-shrink-0">
                                  {getTransactionIcon(transaction.type, transaction.rawType)}
                                </div>
                                <div className="text-sm font-semibold text-gray-900">
                                  {transaction.description}
                                </div>
                              </div>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap text-xs text-gray-500">
                              {transaction.date} • {transaction.time}
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <span className={`text-sm font-black ${
                                transaction.type === 'credit' ? 'text-emerald-600' : 'text-rose-600'
                              }`}>
                                {transaction.type === 'credit' ? '+' : '-'}₹{transaction.amount.toLocaleString('en-IN')}
                              </span>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <span className={`inline-flex px-2.5 py-0.5 text-[10px] font-bold rounded-full uppercase ${getStatusBadge(transaction.status)}`}>
                                {transaction.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Add Funds Modal */}
      {showAddFundsModal && (
        <div className="fixed inset-0 bg-gray-900/60 backdrop-blur-sm overflow-y-auto h-full w-full z-50 flex items-center justify-center p-4">
          <div className="relative w-full max-w-md bg-white rounded-2xl shadow-2xl p-6 border border-gray-100">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                <span>💰</span> Add Funds to Wallet
              </h3>
              <button
                onClick={() => setShowAddFundsModal(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg"
              >
                ✕
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1.5">
                  Deposit Amount (₹)
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-bold">₹</span>
                  <input
                    type="number"
                    value={addAmount}
                    onChange={(e) => setAddAmount(e.target.value)}
                    className="w-full pl-8 pr-4 py-2.5 border-2 border-gray-200 rounded-xl focus:outline-none focus:border-emerald-500 text-lg font-bold"
                    placeholder="Enter amount"
                    min="100"
                    max="500000"
                  />
                </div>
                <p className="text-[11px] text-gray-500 mt-1">Minimum: ₹100 • Instant wallet credit via Razorpay / Mock Gateway</p>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {[1000, 5000, 10000].map(amount => (
                  <button
                    key={amount}
                    type="button"
                    onClick={() => setAddAmount(amount.toString())}
                    className="border border-gray-200 rounded-xl py-2 text-xs font-bold text-gray-700 hover:bg-gray-50 transition"
                  >
                    +₹{amount.toLocaleString('en-IN')}
                  </button>
                ))}
              </div>

              <div className="bg-emerald-50 border border-emerald-200 p-3.5 rounded-xl">
                <h4 className="text-xs font-bold text-emerald-900 mb-1 flex items-center gap-1.5">
                  <ShieldCheck size={14} className="text-emerald-700" />
                  100% Escrow Protected:
                </h4>
                <p className="text-xs text-emerald-800 leading-relaxed">
                  Funds deposited to your wallet are held securely and only committed to escrow when you place winning bids.
                </p>
              </div>

              {(import.meta.env.VITE_RAZORPAY_KEY_ID || 'rzp_test_').startsWith('rzp_test_') && (
                <div className="bg-amber-50 border border-amber-200 p-3 rounded-xl text-xs text-amber-900 space-y-1">
                  <div className="font-bold">Razorpay Test Mode Tip:</div>
                  <p>
                    PhonePe / GPay app links do not work in Test Mode. Select <strong>Enter Test UPI ID</strong> and enter{' '}
                    <code className="bg-amber-100 px-1.5 py-0.5 rounded font-mono font-bold">success@razorpay</code>{' '}
                    (or use <strong>Netbanking / Card</strong> and click Success).
                  </p>
                </div>
              )}

              <div className="flex space-x-3 pt-2">
                <button
                  onClick={handleAddFunds}
                  disabled={!addAmount || parseInt(addAmount) < 100}
                  className="flex-1 bg-emerald-600 text-white py-2.5 rounded-xl font-bold hover:bg-emerald-700 transition disabled:bg-gray-300 disabled:cursor-not-allowed shadow-md shadow-emerald-200"
                >
                  Proceed to Payment
                </button>
                <button
                  onClick={() => setShowAddFundsModal(false)}
                  className="px-4 py-2.5 bg-gray-100 text-gray-700 rounded-xl hover:bg-gray-200 transition font-semibold"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Withdraw Funds Modal */}
      {showWithdrawModal && (
        <div className="fixed inset-0 bg-gray-900/60 backdrop-blur-sm overflow-y-auto h-full w-full z-50 flex items-center justify-center p-4">
          <div className="relative w-full max-w-md bg-white rounded-2xl shadow-2xl p-6 border border-gray-100">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                <span>🏦</span> Withdraw to Bank
              </h3>
              <button
                onClick={() => setShowWithdrawModal(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleWithdraw} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1.5">
                  Withdrawal Amount (₹)
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-bold">₹</span>
                  <input
                    type="number"
                    value={withdrawAmount}
                    onChange={(e) => setWithdrawAmount(e.target.value)}
                    className="w-full pl-8 pr-4 py-2.5 border-2 border-gray-200 rounded-xl focus:outline-none focus:border-emerald-500 text-lg font-bold"
                    placeholder="Enter amount"
                    min="1"
                    max={walletBalance}
                    required
                  />
                </div>
                <p className="text-[11px] text-gray-500 mt-1">Available balance: ₹{walletBalance.toLocaleString('en-IN')}</p>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1.5">
                  Bank / UPI Account Details
                </label>
                <input
                  type="text"
                  value={bankDetails}
                  onChange={(e) => setBankDetails(e.target.value)}
                  className="w-full px-3.5 py-2.5 border-2 border-gray-200 rounded-xl focus:outline-none focus:border-emerald-500 text-sm font-medium"
                  placeholder="Account Number & IFSC or UPI ID"
                />
              </div>

              <div className="flex space-x-3 pt-2">
                <button
                  type="submit"
                  disabled={submittingWithdraw || !withdrawAmount || parseFloat(withdrawAmount) > walletBalance}
                  className="flex-1 bg-emerald-600 text-white py-2.5 rounded-xl font-bold hover:bg-emerald-700 transition disabled:bg-gray-300 disabled:cursor-not-allowed shadow-md shadow-emerald-200"
                >
                  {submittingWithdraw ? 'Processing...' : 'Confirm Withdrawal'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowWithdrawModal(false)}
                  className="px-4 py-2.5 bg-gray-100 text-gray-700 rounded-xl hover:bg-gray-200 transition font-semibold"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Wallet;
