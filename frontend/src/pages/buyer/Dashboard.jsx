import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import { toast } from 'react-hot-toast';
import { Gavel, Trophy, Wallet, BarChart3, Calendar, Radio, RefreshCw, Store } from 'lucide-react';

const Dashboard = () => {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [activeTab, setActiveTab] = useState('overview');
  const [loading, setLoading] = useState(true);

  const [stats, setStats] = useState({
    activeBids: 0,
    wonBids: 0,
    totalSpent: 0,
    successRate: '0%'
  });

  const [actionLoadingId, setActionLoadingId] = useState(null);

  const handleConfirmDelivery = async (orderId) => {
    if (!window.confirm('Confirm that you have received this produce lot? This will release the escrow funds to the farmer.')) return;
    try {
      setActionLoadingId(orderId);
      const res = await api.put(`/users/orders/${orderId}/status`, { status: 'DELIVERED' });
      toast.success(res.message || 'Delivery confirmed & escrow released!');
      fetchDashboardData();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to confirm delivery');
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleCancelOrder = async (orderId) => {
    if (!window.confirm('Cancel this order? If not yet shipped, the escrowed funds will be refunded to your wallet.')) return;
    try {
      setActionLoadingId(orderId);
      const res = await api.put(`/users/orders/${orderId}/status`, { status: 'CANCELLED' });
      toast.success(res.message || 'Order cancelled & escrow refunded!');
      fetchDashboardData();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to cancel order');
    } finally {
      setActionLoadingId(null);
    }
  };
  const [activeBids, setActiveBids] = useState([]);
  const [wonAuctions, setWonAuctions] = useState([]);
  const [liveAuctions, setLiveAuctions] = useState([]);
  const [recentActivity, setRecentActivity] = useState([]);

  useEffect(() => {
    fetchDashboardData();
  }, []);

  const fetchDashboardData = async () => {
    try {
      setLoading(true);

      // Fetch Stats
      const statsRes = await api.get('/users/dashboard-stats');
      const s = statsRes?.data || statsRes || {};
      const totalBids = s.totalBids || (s.activeBids + s.wonBids) || 0;
      const wonBids = s.wonBids || 0;
      const rate = totalBids > 0 ? Math.round((wonBids / totalBids) * 100) : (wonBids > 0 ? 100 : 0);

      setStats({
        activeBids: s.activeBids || 0,
        wonBids: s.wonBids || 0,
        totalSpent: s.totalSpent || 0,
        successRate: `${rate}%`
      });

      // Fetch Active Bids
      const bidsRes = await api.get('/auctions/user/bids?status=ACTIVE');
      const bidsList = Array.isArray(bidsRes)
        ? bidsRes
        : (bidsRes?.data && Array.isArray(bidsRes.data))
        ? bidsRes.data
        : (bidsRes?.data?.data && Array.isArray(bidsRes.data.data))
        ? bidsRes.data.data
        : [];
      setActiveBids(bidsList);

      // Fetch Won Auctions (Orders)
      const ordersRes = await api.get('/users/orders');
      const ordersList = Array.isArray(ordersRes)
        ? ordersRes
        : (ordersRes?.data && Array.isArray(ordersRes.data))
        ? ordersRes.data
        : (ordersRes?.data?.data && Array.isArray(ordersRes.data.data))
        ? ordersRes.data.data
        : [];
      setWonAuctions(ordersList);

      // Fetch Live Sessions
      const liveRes = await api.get('/auctions/sessions?status=LIVE');
      if (Array.isArray(liveRes)) {
        setLiveAuctions(liveRes);
      } else if (liveRes?.data && Array.isArray(liveRes.data)) {
        setLiveAuctions(liveRes.data);
      } else if (liveRes?.success && Array.isArray(liveRes.data)) {
        setLiveAuctions(liveRes.data);
      } else {
        setLiveAuctions([]);
      }

    } catch (error) {
      console.error('Error fetching dashboard data:', error);
      toast.error('Failed to load dashboard data');
    } finally {
      setLoading(false);
    }
  };

  const formatCurrency = (amount) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0
    }).format(amount);
  };

  const getStatusBadge = (status) => {
    const statusConfig = {
      'ACTIVE': 'bg-blue-100 text-blue-800',
      'WON': 'bg-green-100 text-green-800',
      'LOST': 'bg-red-100 text-red-800',
      'DELIVERED': 'bg-green-100 text-green-800',
      'SHIPPED': 'bg-yellow-100 text-yellow-800',
      'CONFIRMED': 'bg-blue-100 text-blue-800',
      'PENDING': 'bg-yellow-100 text-yellow-800'
    };
    return statusConfig[status] || 'bg-gray-100 text-gray-800';
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-green-600"></div>
      </div>
    );
  }

  const statCards = [
    { title: 'Active Bids', value: stats.activeBids, icon: Gavel, color: 'bg-blue-500' },
    { title: 'Won Auctions', value: stats.wonBids, icon: Trophy, color: 'bg-green-500' },
    { title: 'Total Spent', value: formatCurrency(stats.totalSpent), icon: Wallet, color: 'bg-purple-500' },
    { title: 'Success Rate', value: stats.successRate, icon: BarChart3, color: 'bg-orange-500' }
  ];

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="mb-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-gray-900">Buyer Dashboard</h1>
            <p className="text-gray-600 mt-2">Welcome back, {user?.name}</p>
          </div>
          <button
            onClick={() => {
              fetchDashboardData();
              toast.success('Stats refreshed!');
            }}
            className="self-start sm:self-auto inline-flex items-center gap-2 px-4 py-2 bg-white hover:bg-gray-100 text-gray-700 text-sm font-medium rounded-lg border border-gray-300 shadow-sm transition"
          >
            <RefreshCw className="h-4 w-4 text-gray-500" />
            <span>Refresh Stats</span>
          </button>
        </div>

        {/* Stats Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
          {statCards.map((stat, index) => {
            const Icon = stat.icon;
            return (
              <div key={index} className="bg-white p-6 rounded-xl shadow-lg border border-gray-100">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-gray-600">{stat.title}</p>
                    <p className="text-2xl font-bold text-gray-900 mt-1">{stat.value}</p>
                  </div>
                  <div className={`${stat.color} p-3 rounded-lg text-white`}>
                    <Icon className="h-6 w-6" />
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Navigation Tabs */}
        <div className="bg-white rounded-xl shadow-lg border border-gray-100 mb-8">
          <div className="border-b border-gray-200">
            <nav className="flex space-x-8 px-6 overflow-x-auto" style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }} aria-label="Tabs">
              {[
                { id: 'overview', name: 'Overview', icon: BarChart3 },
                { id: 'active-bids', name: 'Active Bids', icon: Gavel },
                { id: 'won-auctions', name: 'Won Auctions', icon: Trophy },
                { id: 'live-auctions', name: 'Live Sessions', icon: Radio }
              ].map((tab) => {
                const TabIcon = tab.icon;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`${activeTab === tab.id
                      ? 'border-green-500 text-green-600'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                      } whitespace-nowrap flex-shrink-0 py-4 px-1 border-b-2 font-medium text-sm flex items-center space-x-2`}
                  >
                    <TabIcon className="h-4 w-4" />
                    <span>{tab.name}</span>
                  </button>
                );
              })}
            </nav>
        </div>

          <div className="p-6">
            {/* Overview Tab */}
            {activeTab === 'overview' && (
              <div className="space-y-6">
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {/* Quick Actions */}
                  <div className="bg-gradient-to-r from-green-50 to-blue-50 p-6 rounded-lg">
                    <h3 className="text-lg font-semibold text-gray-900 mb-4">Quick Actions</h3>
                    <div className="space-y-3">
                      <button
                        onClick={() => navigate('/apmc-schedule')}
                        className="w-full bg-green-600 text-white px-4 py-3 rounded-lg hover:bg-green-700 transition-colors flex items-center justify-center space-x-2"
                      >
                        <Calendar className="h-5 w-5" />
                        <span>Find Auction Sessions</span>
                      </button>
                      <button
                        onClick={() => navigate('/wallet')}
                        className="w-full bg-purple-600 text-white px-4 py-3 rounded-lg hover:bg-purple-700 transition-colors flex items-center justify-center space-x-2"
                      >
                        <Wallet className="h-5 w-5" />
                        <span>Add Funds to Wallet</span>
                      </button>
                      <button
                        onClick={() => navigate('/marketplace')}
                        className="w-full bg-emerald-600 text-white px-4 py-3 rounded-lg hover:bg-emerald-700 transition-colors flex items-center justify-center space-x-2"
                      >
                        <Store className="h-5 w-5" />
                        <span>Browse Farmers' Marketplace</span>
                      </button>
                      <button
                        onClick={() => setActiveTab('live-auctions')}
                        className="w-full bg-orange-600 text-white px-4 py-3 rounded-lg hover:bg-orange-700 transition-colors flex items-center justify-center space-x-2"
                      >
                        <Radio className="h-5 w-5" />
                        <span>Browse Live Sessions</span>
                      </button>
                    </div>
                  </div>

                  {/* Recent Activity (Placeholder for now as generic activity feed logic is complex) */}
                  <div className="bg-white rounded-lg border border-gray-100 p-6">
                    <h3 className="text-lg font-semibold text-gray-900 mb-4">Recent Wins</h3>
                    <div className="space-y-3">
                      {wonAuctions.length > 0 ? wonAuctions.slice(0, 3).map((order) => (
                        <div key={order.id} className="flex items-start space-x-3 p-3 bg-gray-50 rounded-lg">
                          <div className="p-2 rounded-lg bg-emerald-100 text-emerald-700">
                            <Trophy className="h-5 w-5" />
                          </div>
                          <div className="flex-1">
                            <p className="text-sm text-gray-800">You won <b>{order.produce?.title}</b></p>
                            <p className="text-xs text-gray-500 mt-1">{new Date(order.createdAt).toLocaleDateString()}</p>
                          </div>
                        </div>
                      )) : (
                        <p className="text-gray-500 text-sm">No recent wins yet.</p>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Active Bids Tab */}
            {activeTab === 'active-bids' && (
              <div>
                <div className="flex justify-between items-center mb-6">
                  <h3 className="text-lg font-semibold text-gray-900">Your Active Bids</h3>
                  <button
                    onClick={() => setActiveTab('live-auctions')}
                    className="bg-green-600 text-white px-4 py-2 rounded-lg hover:bg-green-700 transition-colors"
                  >
                    Browse Sessions
                  </button>
                </div>
                {activeBids.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-gray-200">
                      <thead className="bg-gray-50">
                        <tr>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Produce</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Quantity</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Your Bid</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Date</th>
                        </tr>
                      </thead>
                      <tbody className="bg-white divide-y divide-gray-200">
                        {activeBids.map((bid) => (
                          <tr key={bid.id} className="hover:bg-gray-50">
                            <td className="px-6 py-4 whitespace-nowrap">
                              <div className="text-sm font-medium text-gray-900">{bid.produce?.title || 'Unknown Item'}</div>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{bid.quantity}</td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <div className="text-sm font-medium text-green-600">{formatCurrency(bid.amount)}</div>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <span className={`inline-flex px-2 py-1 text-xs font-semibold rounded-full ${getStatusBadge(bid.status)}`}>
                                {bid.status}
                              </span>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                              {new Date(bid.createdAt).toLocaleString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="text-center py-12 text-gray-500">
                    No active bids found.
                  </div>
                )}
              </div>
            )}

            {/* Won Auctions Tab */}
            {activeTab === 'won-auctions' && (
              <div>
                <div className="flex justify-between items-center mb-6">
                  <h3 className="text-lg font-semibold text-gray-900">Your Won Auctions</h3>
                </div>
                {wonAuctions.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-gray-200">
                      <thead className="bg-gray-50">
                        <tr>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Produce</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Quantity</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Final Price</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Date</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
                          <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="bg-white divide-y divide-gray-200">
                        {wonAuctions.map((order) => (
                          <tr key={order.id} className="hover:bg-gray-50">
                            <td className="px-6 py-4 whitespace-nowrap">
                              <div className="text-sm font-medium text-gray-900">{order.produce?.title || 'Produce Lot'}</div>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{(order.quantity || order.produce?.quantity || '-')} {order.produce?.unit || 'kg'}</td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <div className="text-sm font-medium text-gray-900">{formatCurrency(order.amount || order.bid?.amount || 0)}</div>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{new Date(order.createdAt).toLocaleDateString()}</td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <span className={`inline-flex px-2 py-1 text-xs font-semibold rounded-full ${getStatusBadge(order.status)}`}>
                                {order.status}
                              </span>
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                              {order.status === 'SHIPPED' && (
                                <button
                                  onClick={() => handleConfirmDelivery(order.id)}
                                  disabled={actionLoadingId === order.id}
                                  className="px-3 py-1 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition text-xs font-bold mr-2"
                                >
                                  {actionLoadingId === order.id ? 'Releasing...' : 'Confirm Delivery'}
                                </button>
                              )}
                              {order.status === 'CONFIRMED' && (
                                <>
                                  <button
                                    onClick={() => handleConfirmDelivery(order.id)}
                                    disabled={actionLoadingId === order.id}
                                    className="px-2.5 py-1 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition text-xs font-semibold mr-2"
                                    title="Received directly at APMC yard"
                                  >
                                    Confirm Pickup
                                  </button>
                                  <button
                                    onClick={() => handleCancelOrder(order.id)}
                                    disabled={actionLoadingId === order.id}
                                    className="px-2 py-1 bg-rose-50 text-rose-700 border border-rose-200 rounded-lg hover:bg-rose-100 transition text-xs font-medium mr-2"
                                  >
                                    Cancel
                                  </button>
                                </>
                              )}
                              <button
                                onClick={() => navigate('/wallet')}
                                className="text-emerald-700 hover:text-emerald-900 text-xs font-bold"
                              >
                                Escrow Details
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="text-center py-12 text-gray-500">
                    No won auctions yet.
                  </div>
                )}
              </div>
            )}

            {/* Live Sessions Tab */}
            {activeTab === 'live-auctions' && (
              <div>
                <div className="flex justify-between items-center mb-6">
                  <h3 className="text-lg font-semibold text-gray-900">Live Auction Sessions</h3>
                  <button onClick={fetchDashboardData} className="bg-green-600 text-white px-4 py-2 rounded-lg hover:bg-green-700 transition-colors">
                    Refresh
                  </button>
                </div>
                {liveAuctions.length > 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                    {liveAuctions.map((session) => (
                      <div key={session.id} className="bg-white border border-gray-200 rounded-lg p-6 hover:shadow-lg transition-shadow">
                        <div className="flex items-center justify-between mb-4">
                          <h4 className="text-lg font-semibold text-gray-900">{session.apmc?.name || 'Unknown APMC'}</h4>
                          <span className="inline-flex items-center gap-1.5 bg-red-100 text-red-800 text-xs font-semibold px-2.5 py-0.5 rounded-full">
                            <span className="h-2 w-2 rounded-full bg-red-500 animate-pulse"></span> LIVE
                          </span>
                        </div>
                        <div className="space-y-2 mb-4">
                          <div className="flex justify-between">
                            <span className="text-sm text-gray-600">Location:</span>
                            <span className="text-sm font-medium">{session.apmc?.location || 'N/A'}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-sm text-gray-600">Category:</span>
                            <span className="text-sm font-medium">{session.category || 'General'}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-sm text-gray-600">Active Participants:</span>
                            <span className="text-sm font-medium">
                              {Array.isArray(session.participants)
                                ? session.participants.length
                                : (session._count?.registrations || session.participants || 0)}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-sm text-gray-600">End Time:</span>
                            <span className="text-sm font-medium text-red-600">
                              {session.endTime ? new Date(session.endTime).toLocaleTimeString() : 'Unknown'}
                            </span>
                          </div>
                        </div>
                        <button
                          onClick={() => navigate(`/session/${session.id}`)}
                          className="w-full bg-green-600 text-white py-2 px-4 rounded-lg hover:bg-green-700 transition-colors font-medium shadow-sm hover:shadow"
                        >
                          Join Session
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-center py-12 text-gray-500">
                    No live sessions available. Check the schedule to book upcoming spots!
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default Dashboard;