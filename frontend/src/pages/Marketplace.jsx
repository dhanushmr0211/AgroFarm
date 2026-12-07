import { useState, useEffect, useMemo } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import api from '../api'
import toast from 'react-hot-toast'
import io from 'socket.io-client'
import {
  Store,
  Search,
  Filter,
  MapPin,
  Calendar,
  ShieldCheck,
  CheckCircle,
  AlertTriangle,
  ArrowRight,
  Plus,
  Wallet,
  Tag,
  Check,
  X,
  RefreshCw,
  Sparkles,
  ShoppingBag,
  Clock,
  Layers,
  Award
} from 'lucide-react'

// Produce fallback image catalog
const PRODUCE_FALLBACK_IMAGES = {
  'Tomato': 'https://images.unsplash.com/photo-1592924357228-91a4daadcfea?auto=format&fit=crop&w=800&q=80',
  'Onion': 'https://images.unsplash.com/photo-1618512496248-a07fe83aa8cb?auto=format&fit=crop&w=800&q=80',
  'Potato': 'https://images.unsplash.com/photo-1518977676601-b53f82aba655?auto=format&fit=crop&w=800&q=80',
  'Beans': 'https://images.unsplash.com/photo-1551893665-f843f600794e?auto=format&fit=crop&w=800&q=80',
  'Wheat': 'https://images.unsplash.com/photo-1574323347407-f5e1ad6d020b?auto=format&fit=crop&w=800&q=80',
  'Rice': 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=800&q=80',
  'Cotton': 'https://images.unsplash.com/photo-1606041008023-472dfb5e530f?auto=format&fit=crop&w=800&q=80',
  'Sugarcane': 'https://images.unsplash.com/photo-1594489428504-5c0c480a15fd?auto=format&fit=crop&w=800&q=80',
  'Carrot': 'https://images.unsplash.com/photo-1598170845058-32b9d6a5da37?auto=format&fit=crop&w=800&q=80',
  'Chilli': 'https://images.unsplash.com/photo-1588252303782-cb80119abd6d?auto=format&fit=crop&w=800&q=80'
}

const getDefaultProduceImage = (title, category) => {
  if (!title && !category) return 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=800&q=80'
  const matchedKey = Object.keys(PRODUCE_FALLBACK_IMAGES).find((k) =>
    (title && title.toLowerCase().includes(k.toLowerCase())) ||
    (category && category.toLowerCase().includes(k.toLowerCase()))
  )
  return matchedKey ? PRODUCE_FALLBACK_IMAGES[matchedKey] : 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=800&q=80'
}

const extractImages = (rawImages) => {
  if (!rawImages) return []
  if (Array.isArray(rawImages)) {
    return rawImages.map((img) => (typeof img === 'string' ? img : img?.url || '')).filter(Boolean)
  }
  if (typeof rawImages === 'string') {
    try {
      let parsed = JSON.parse(rawImages)
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed) } catch (_) {}
      }
      if (Array.isArray(parsed)) {
        return parsed.map((img) => (typeof img === 'string' ? img : img?.url || '')).filter(Boolean)
      }
      if (typeof parsed === 'string' && (parsed.startsWith('http') || parsed.startsWith('data:') || parsed.startsWith('/'))) {
        return [parsed]
      }
    } catch {
      if (rawImages.startsWith('http') || rawImages.startsWith('data:') || rawImages.startsWith('/')) {
        return [rawImages]
      }
    }
  }
  return []
}

const CATEGORIES = [
  'ALL',
  'VEGETABLES',
  'FRUITS',
  'GRAINS',
  'PULSES',
  'SPICES',
  'COMMODITIES'
]

const GRADES = ['ALL', 'Grade A', 'Grade B', 'Premium', 'Standard']

export default function Marketplace() {
  const { user, isAuthenticated } = useAuth()
  const navigate = useNavigate()

  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('ALL')
  const [grade, setGrade] = useState('ALL')
  const [apmcId, setApmcId] = useState('ALL')
  const [apmcs, setApmcs] = useState([])
  const [showSold, setShowSold] = useState(false)
  const [sortBy, setSortBy] = useState('newest')

  // Buy Checkout Modal State
  const [selectedProduceForBuy, setSelectedProduceForBuy] = useState(null)
  const [deliveryAddress, setDeliveryAddress] = useState('')
  const [walletBalance, setWalletBalance] = useState(0)
  const [loadingWallet, setLoadingWallet] = useState(false)
  const [isPurchasing, setIsPurchasing] = useState(false)

  // Fetch produce items
  const fetchMarketplaceItems = async (isSilent = false) => {
    if (!isSilent) setLoading(true)
    try {
      const params = new URLSearchParams()
      if (category !== 'ALL') params.append('category', category)
      if (grade !== 'ALL') params.append('grade', grade)
      if (apmcId !== 'ALL') params.append('apmcId', apmcId)
      if (search.trim()) params.append('search', search.trim())
      if (showSold) params.append('includeSold', 'true')
      params.append('limit', '50')

      const response = await api.get(`/marketplace?${params.toString()}`)
      if (response.success) {
        setItems(response.data || [])
      }
    } catch (error) {
      console.error('Failed to load marketplace items:', error)
      toast.error('Failed to load marketplace produce')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  // Fetch APMC list
  const fetchApmcs = async () => {
    try {
      const response = await api.get('/auth/apmcs')
      const list = response?.data || response || []
      setApmcs(Array.isArray(list) ? list : [])
    } catch (err) {
      console.error('Failed to load APMCs', err)
    }
  }

  // Fetch buyer wallet balance
  const fetchBuyerWallet = async () => {
    if (!isAuthenticated) return
    try {
      setLoadingWallet(true)
      const res = await api.get('/wallet')
      if (res.success && res.data) {
        setWalletBalance(Number(res.data.balance) || 0)
      }
    } catch (err) {
      console.error('Failed to fetch wallet balance', err)
    } finally {
      setLoadingWallet(false)
    }
  }

  useEffect(() => {
    fetchApmcs()
  }, [])

  useEffect(() => {
    if (isAuthenticated) {
      fetchBuyerWallet()
    } else {
      setWalletBalance(0)
    }
  }, [isAuthenticated])

  useEffect(() => {
    fetchMarketplaceItems()
  }, [category, grade, apmcId, showSold])

  // Continuous live monitoring via Socket.IO
  useEffect(() => {
    const rawUrl = import.meta.env.VITE_API_URL
    const socketUrl = rawUrl ? rawUrl.replace(/\/api\/?$/, '').replace(/\/$/, '') : 'http://localhost:5001'
    const socket = io(socketUrl, { transports: ['websocket', 'polling'] })

    socket.on('marketplace_updated', (data) => {
      console.log('⚡ Marketplace update received:', data)
      // Update item in local list or refetch
      setItems((prev) =>
        prev.map((item) => {
          if (item.id === data.produceId) {
            return {
              ...item,
              status: data.status || (data.isSold ? 'SOLD' : item.status),
              isSold: data.isSold ?? (data.status === 'SOLD'),
              inLiveAuction: data.inLiveAuction ?? (data.status === 'LIVE'),
              isMarketplace: data.isMarketplace ?? item.isMarketplace,
              marketplacePrice: data.marketplacePrice ?? item.marketplacePrice
            }
          }
          return item
        })
      )
    })

    socket.on('produce_sold', (data) => {
      console.log('🏆 Produce sold notification:', data)
      setItems((prev) =>
        prev.map((item) =>
          item.id === data.produceId
            ? { ...item, status: 'SOLD', isSold: true, isAvailableForDirectBuy: false }
            : item
        )
      )
    })

    socket.on('auction_started', (data) => {
      if (data?.produce?.id) {
        setItems((prev) =>
          prev.map((item) =>
            item.id === data.produce.id ? { ...item, status: 'LIVE', inLiveAuction: true } : item
          )
        )
      }
    })

    return () => {
      socket.disconnect()
    }
  }, [])

  // Handle open Buy Modal
  const handleOpenBuyModal = (produce) => {
    if (!isAuthenticated) {
      toast('Please log in as a buyer to purchase directly', { icon: '🔒' })
      navigate('/login')
      return
    }

    if (user?.role === 'FARMER' && produce.farmerId === user.id) {
      toast.error('You cannot buy your own produce')
      return
    }

    if (user?.role !== 'BUYER' && user?.role !== 'ADMIN') {
      toast.error('Only buyers can purchase produce directly')
      return
    }

    setSelectedProduceForBuy(produce)
    setDeliveryAddress(user?.address || produce.pickupLocation || '')
    fetchBuyerWallet()
  }

  // Handle direct buy execution
  const handleConfirmPurchase = async () => {
    if (!selectedProduceForBuy) return
    const price = selectedProduceForBuy.effectivePrice || selectedProduceForBuy.basePrice

    if (walletBalance < price) {
      toast.error('Insufficient wallet balance. Please add funds to proceed.')
      return
    }

    try {
      setIsPurchasing(true)
      const res = await api.post(`/marketplace/${selectedProduceForBuy.id}/buy`, {
        deliveryAddress
      })

      if (res.success) {
        toast.success('🎉 Purchase successful! Escrow locked safely.')
        setSelectedProduceForBuy(null)
        fetchMarketplaceItems(true)
        fetchBuyerWallet()
      } else {
        toast.error(res.message || 'Purchase failed')
      }
    } catch (error) {
      console.error('Marketplace direct buy error:', error)
      toast.error(error.response?.data?.message || error.message || 'Failed to complete purchase')
    } finally {
      setIsPurchasing(false)
    }
  }

  // Filtered and sorted items
  const displayItems = useMemo(() => {
    let result = [...items]

    if (search.trim()) {
      const q = search.toLowerCase()
      result = result.filter(
        (item) =>
          item.title?.toLowerCase().includes(q) ||
          item.category?.toLowerCase().includes(q) ||
          item.farmer?.name?.toLowerCase().includes(q) ||
          item.variety?.toLowerCase().includes(q)
      )
    }

    if (sortBy === 'price-low') {
      result.sort((a, b) => a.effectivePrice - b.effectivePrice)
    } else if (sortBy === 'price-high') {
      result.sort((a, b) => b.effectivePrice - a.effectivePrice)
    } else {
      // Newest first
      result.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    }

    return result
  }, [items, search, sortBy])

  return (
    <div className="min-h-screen bg-gray-50 pb-20">
      {/* Top Hero Banner */}
      <div className="bg-gradient-to-r from-emerald-800 via-emerald-700 to-teal-800 text-white py-12 px-4 sm:px-6 lg:px-8 shadow-inner">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-8">
          <div className="space-y-4 max-w-2xl">
            <div className="inline-flex items-center gap-2 bg-emerald-900/60 backdrop-blur-md px-3.5 py-1.5 rounded-full text-xs font-semibold text-emerald-200 border border-emerald-400/30">
              <Store size={14} className="text-emerald-400" />
              <span>Direct From Verified Farmers</span>
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
              <span>Live Monitored</span>
            </div>
            <h1 className="text-3xl sm:text-5xl font-extrabold tracking-tight font-serif">
              Farmers' Marketplace
            </h1>
            <p className="text-emerald-100 text-sm sm:text-base leading-relaxed">
              Browse authentic farmer produce ready for instant direct purchase. Every transaction is 100% Escrow protected — funds are held safely until you inspect and verify delivery.
            </p>
          </div>

          <div className="bg-white/10 backdrop-blur-md border border-white/20 p-5 rounded-2xl flex flex-col gap-3 min-w-[280px] text-white">
            <div className="flex items-center gap-2 font-bold text-sm text-emerald-200">
              <ShieldCheck size={18} /> Escrow Guarantee
            </div>
            <p className="text-xs text-emerald-100">
              Live automated synchronization ensures items sold in mandi auctions are instantly removed. Zero risk of double booking.
            </p>
            {isAuthenticated && user?.role === 'BUYER' && (
              <div className="pt-2 border-t border-white/15 flex items-center justify-between text-xs">
                <span>Your Wallet Balance:</span>
                <span className="font-extrabold text-white text-sm">₹{walletBalance.toLocaleString('en-IN')}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-8 space-y-6">
        {/* Search & Filter Toolbar */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-4 sm:p-6 space-y-4">
          <div className="flex flex-col sm:flex-row gap-4 items-center justify-between">
            {/* Search Input */}
            <div className="relative w-full sm:w-96">
              <Search size={18} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search produce, farmer, variety..."
                className="w-full pl-10 pr-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              {search && (
                <button
                  onClick={() => setSearch('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                >
                  <X size={16} />
                </button>
              )}
            </div>

            {/* Controls Right */}
            <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto justify-end">
              {/* APMC Selector */}
              <select
                value={apmcId}
                onChange={(e) => setApmcId(e.target.value)}
                className="bg-gray-50 border border-gray-200 rounded-xl px-3 py-2 text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              >
                <option value="ALL">All APMC Mandis</option>
                {apmcs.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.location})
                  </option>
                ))}
              </select>

              {/* Grade Selector */}
              <select
                value={grade}
                onChange={(e) => setGrade(e.target.value)}
                className="bg-gray-50 border border-gray-200 rounded-xl px-3 py-2 text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              >
                <option value="ALL">All Grades</option>
                <option value="Grade A">Grade A</option>
                <option value="Grade B">Grade B</option>
                <option value="Premium">Premium</option>
                <option value="Standard">Standard</option>
              </select>

              {/* Sort By */}
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
                className="bg-gray-50 border border-gray-200 rounded-xl px-3 py-2 text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              >
                <option value="newest">Newest First</option>
                <option value="price-low">Price: Low to High</option>
                <option value="price-high">Price: High to Low</option>
              </select>

              {/* Toggle Show Sold */}
              <label className="flex items-center gap-1.5 text-xs font-medium text-gray-600 cursor-pointer bg-gray-50 px-3 py-2 rounded-xl border border-gray-200">
                <input
                  type="checkbox"
                  checked={showSold}
                  onChange={(e) => setShowSold(e.target.checked)}
                  className="rounded text-emerald-600 focus:ring-emerald-500 h-3.5 w-3.5"
                />
                <span>Include Sold</span>
              </label>

              {/* Refresh button */}
              <button
                onClick={() => {
                  setRefreshing(true)
                  fetchMarketplaceItems(true)
                }}
                disabled={refreshing}
                className="p-2 rounded-xl text-gray-500 hover:text-emerald-600 hover:bg-emerald-50 transition-colors"
                title="Refresh listings"
              >
                <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>

          {/* Category Tabs */}
          <div className="flex items-center gap-2 overflow-x-auto pb-1 pt-2 scrollbar-none border-t border-gray-100">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                onClick={() => setCategory(cat)}
                className={`px-3.5 py-1.5 rounded-full text-xs font-bold whitespace-nowrap transition-all ${
                  category === cat
                    ? 'bg-emerald-600 text-white shadow-sm shadow-emerald-600/30'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {cat === 'ALL' ? 'All Categories' : cat}
              </button>
            ))}
          </div>
        </div>

        {/* Listings Grid */}
        {loading ? (
          <div className="text-center py-20 bg-white rounded-2xl border border-gray-200 shadow-sm">
            <RefreshCw size={36} className="animate-spin mx-auto text-emerald-600 mb-4" />
            <p className="text-gray-600 font-medium">Loading fresh farmers' produce...</p>
          </div>
        ) : displayItems.length === 0 ? (
          <div className="text-center py-20 bg-white rounded-2xl border border-gray-200 shadow-sm px-4">
            <Store size={48} className="mx-auto text-gray-300 mb-4" />
            <h3 className="text-lg font-bold text-gray-800 mb-1">No Produce Found</h3>
            <p className="text-sm text-gray-500 max-w-md mx-auto mb-6">
              There are currently no produce lots matching your filter criteria. Try clearing filters or check back shortly.
            </p>
            <button
              onClick={() => {
                setSearch('')
                setCategory('ALL')
                setGrade('ALL')
                setApmcId('ALL')
                setShowSold(false)
              }}
              className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold py-2.5 px-5 rounded-xl transition shadow-sm"
            >
              Reset All Filters
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
            {displayItems.map((item) => {
              const photos = extractImages(item.images)
              const imageUrl = photos.length > 0 ? photos[0] : getDefaultProduceImage(item.title, item.category)
              const isSold = item.status === 'SOLD' || item.isSold
              const isLive = item.status === 'LIVE' || item.inLiveAuction

              return (
                <div
                  key={item.id}
                  className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between group"
                >
                  <div>
                    {/* Image Header with Live Badges */}
                    <div className="relative h-44 w-full bg-gray-100 overflow-hidden">
                      <img
                        src={imageUrl}
                        alt={item.title}
                        className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                        onError={(e) => {
                          e.target.onerror = null
                          e.target.src = getDefaultProduceImage(item.title, item.category)
                        }}
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-black/20"></div>

                      {/* Top Badges */}
                      <div className="absolute top-3 left-3 right-3 flex items-center justify-between">
                        <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-black/50 text-white backdrop-blur-md">
                          {item.category}
                        </span>

                        {isSold ? (
                          <span className="text-xs font-extrabold px-2.5 py-0.5 rounded-full bg-gray-900/80 text-white border border-gray-600 backdrop-blur-md">
                            SOLD OUT
                          </span>
                        ) : isLive ? (
                          <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-red-600 text-white animate-pulse shadow-md flex items-center gap-1">
                            <span className="w-1.5 h-1.5 rounded-full bg-white"></span>
                            Live Auction
                          </span>
                        ) : (
                          <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-600 text-white shadow-md flex items-center gap-1">
                            <Check size={12} /> Direct Buy
                          </span>
                        )}
                      </div>

                      {/* Bottom Image Overlay */}
                      <div className="absolute bottom-3 left-3 right-3 flex items-end justify-between text-white">
                        <div>
                          <p className="text-xs text-emerald-300 font-semibold">{item.variety || 'Standard Lot'}</p>
                          <h3 className="text-base font-bold leading-tight drop-shadow-md truncate">
                            {item.title}
                          </h3>
                        </div>
                        {item.grade && (
                          <span className="text-xs font-bold bg-white/20 backdrop-blur-md px-2 py-0.5 rounded text-white border border-white/20">
                            {item.grade}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Card Content Body */}
                    <div className="p-4 space-y-3">
                      {/* Farmer and Location */}
                      <div className="flex items-center justify-between text-xs text-gray-600 pb-2 border-b border-gray-100">
                        <div className="flex items-center gap-1.5">
                          <div className="w-6 h-6 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center font-bold text-xs">
                            {item.farmer?.name?.[0]?.toUpperCase() || 'F'}
                          </div>
                          <span className="font-semibold text-gray-800 truncate max-w-[120px]">
                            {item.farmer?.name || 'Verified Farmer'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 text-gray-500">
                          <MapPin size={13} className="text-emerald-600" />
                          <span className="truncate max-w-[110px]">
                            {item.apmc?.name || item.pickupLocation || 'APMC Yard'}
                          </span>
                        </div>
                      </div>

                      {/* Specs */}
                      <div className="grid grid-cols-2 gap-2 text-xs text-gray-600 bg-gray-50 p-2.5 rounded-xl">
                        <div>
                          <span className="text-gray-400 block">Available Qty</span>
                          <span className="font-bold text-gray-800 text-sm">
                            {item.quantity} {item.unit || 'kg'}
                          </span>
                        </div>
                        <div>
                          <span className="text-gray-400 block">Base Price</span>
                          <span className="font-bold text-gray-600 text-sm">
                            ₹{item.basePrice?.toLocaleString('en-IN')}
                          </span>
                        </div>
                      </div>

                      {/* Price Section */}
                      <div className="pt-1 flex items-baseline justify-between">
                        <div>
                          <span className="text-xs text-emerald-700 font-semibold block">Direct Buy Price</span>
                          <div className="flex items-baseline gap-1">
                            <span className="text-xl font-extrabold text-emerald-800">
                              ₹{item.effectivePrice?.toLocaleString('en-IN')}
                            </span>
                            <span className="text-xs text-gray-400">Total Lot</span>
                          </div>
                        </div>
                        <div className="text-right text-xs text-gray-500">
                          <span>₹{(item.effectivePrice / (item.quantity || 1)).toFixed(1)} / {item.unit || 'kg'}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Card Actions Bottom */}
                  <div className="p-4 pt-0">
                    {isSold ? (
                      <button
                        disabled
                        className="w-full py-2.5 rounded-xl bg-gray-100 text-gray-400 font-bold text-xs cursor-not-allowed text-center"
                      >
                        Item Sold Out
                      </button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenBuyModal(item)}
                          className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 px-3 rounded-xl text-xs transition-colors shadow-sm flex items-center justify-center gap-1.5"
                        >
                          <ShoppingBag size={14} />
                          <span>Buy Now (Escrow)</span>
                        </button>
                        <Link
                          to={`/produce/${item.id}`}
                          className="p-2.5 rounded-xl border border-gray-200 text-gray-600 hover:text-emerald-700 hover:bg-emerald-50 transition-colors"
                          title="View Produce Details"
                        >
                          <ArrowRight size={14} />
                        </Link>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Direct Buy Checkout Modal */}
      {selectedProduceForBuy && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-gray-100 overflow-hidden animate-fadeIn">
            {/* Modal Header */}
            <div className="px-6 py-4 bg-emerald-700 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck size={22} className="text-emerald-300" />
                <h3 className="font-bold text-lg">Confirm Direct Purchase</h3>
              </div>
              <button
                onClick={() => setSelectedProduceForBuy(null)}
                className="text-emerald-200 hover:text-white p-1"
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 space-y-5">
              {/* Item Summary */}
              <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 space-y-2">
                <div className="flex justify-between items-start">
                  <div>
                    <h4 className="font-bold text-gray-900 text-base">{selectedProduceForBuy.title}</h4>
                    <p className="text-xs text-gray-500">
                      Sold by {selectedProduceForBuy.farmer?.name || 'Farmer'} • {selectedProduceForBuy.pickupLocation}
                    </p>
                  </div>
                  <span className="text-xs font-bold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded">
                    {selectedProduceForBuy.quantity} {selectedProduceForBuy.unit}
                  </span>
                </div>
                <div className="pt-2 border-t border-gray-200 flex justify-between items-center">
                  <span className="text-xs text-gray-600">Total Purchase Amount:</span>
                  <span className="text-lg font-extrabold text-emerald-800">
                    ₹{selectedProduceForBuy.effectivePrice?.toLocaleString('en-IN')}
                  </span>
                </div>
              </div>

              {/* Delivery Address */}
              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1.5">
                  Delivery Address / Mandi Pickup Note
                </label>
                <textarea
                  rows={2}
                  value={deliveryAddress}
                  onChange={(e) => setDeliveryAddress(e.target.value)}
                  placeholder="Enter your destination address or APMC Mandi pickup details"
                  className="w-full px-3.5 py-2.5 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>

              {/* Escrow Wallet Balance Check */}
              {(() => {
                const purchaseTotal = selectedProduceForBuy.effectivePrice || selectedProduceForBuy.basePrice || 0
                return (
                  <>
                    <div className="p-4 bg-emerald-50/70 border border-emerald-200 rounded-xl space-y-3">
                      <div className="flex items-center justify-between text-xs font-bold text-emerald-950">
                        <span className="flex items-center gap-1.5">
                          <Wallet size={16} className="text-emerald-600" /> Your Available Wallet Balance
                        </span>
                        <span className="text-sm font-extrabold text-emerald-800">
                          {loadingWallet ? 'Checking...' : `₹${walletBalance.toLocaleString('en-IN')}`}
                        </span>
                      </div>

                      {loadingWallet ? (
                        <div className="flex items-center gap-1.5 text-xs text-gray-600">
                          <RefreshCw size={14} className="animate-spin text-emerald-600" />
                          <span>Verifying wallet balance...</span>
                        </div>
                      ) : walletBalance < purchaseTotal ? (
                        <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-2">
                          <div className="flex items-center gap-1.5 font-bold">
                            <AlertTriangle size={15} className="text-red-600 flex-shrink-0" />
                            <span>Insufficient wallet balance</span>
                          </div>
                          <p>
                            You need ₹{(purchaseTotal - walletBalance).toLocaleString('en-IN')} more to complete this direct purchase.
                          </p>
                          <Link
                            to="/wallet"
                            className="inline-flex items-center gap-1 font-bold text-red-700 hover:text-red-900 underline"
                          >
                            Top Up Wallet Now <ArrowRight size={13} />
                          </Link>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5 text-xs text-emerald-800">
                          <CheckCircle size={15} className="text-emerald-600 flex-shrink-0" />
                          <span>Balance sufficient. Payment will be locked safely in Escrow.</span>
                        </div>
                      )}
                    </div>

                    {/* Escrow Protection Promise */}
                    <div className="text-xs text-gray-500 bg-gray-50 p-3 rounded-xl border border-gray-200 flex gap-2">
                      <ShieldCheck size={18} className="text-emerald-600 flex-shrink-0 mt-0.5" />
                      <p>
                        <strong>100% Escrow Protection:</strong> The seller is notified to dispatch immediately. The funds are released to the farmer ONLY after you confirm delivery inspection.
                      </p>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex gap-3 pt-2">
                      <button
                        type="button"
                        disabled={isPurchasing || loadingWallet || walletBalance < purchaseTotal}
                        onClick={handleConfirmPurchase}
                        className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 px-4 rounded-xl text-sm transition-colors shadow-md disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                      >
                        {isPurchasing ? (
                          <>
                            <RefreshCw size={16} className="animate-spin" />
                            <span>Processing Escrow...</span>
                          </>
                        ) : (
                          <>
                            <Check size={16} />
                            <span>Pay ₹{purchaseTotal.toLocaleString('en-IN')} (Escrow)</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedProduceForBuy(null)}
                        className="px-4 py-3 bg-gray-100 text-gray-700 font-semibold rounded-xl hover:bg-gray-200 transition text-sm"
                      >
                        Cancel
                      </button>
                    </div>
                  </>
                )
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
