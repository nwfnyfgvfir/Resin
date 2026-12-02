package routing

import (
	"context"
	"iter"
	"math/rand/v2"
	"net"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/Resinat/Resin/internal/netutil"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/platform"
	"github.com/puzpuzpuz/xsync/v4"
)

const (
	exitFailureCooldown   = 30 * time.Second
	maxRecentExitFailures = 4
)

type leaseExitFailure struct {
	target   string
	ip       netip.Addr
	nodeHash node.Hash // zero once failures justify putting the exit on cooldown
	untilNs  int64
}

func failoverTargetKey(target string) string {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return strings.ToLower(target)
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return net.JoinHostPort(ip.String(), port)
	}
	return net.JoinHostPort(strings.ToLower(host), port)
}

func (l Lease) failedExits(target string, now time.Time) []netip.Addr {
	if l.exitFailures == nil {
		return nil
	}
	key, nowNs := failoverTargetKey(target), now.UnixNano()
	var exits []netip.Addr
	for _, failure := range l.exitFailures {
		if failure.target == key && failure.untilNs > nowNs && failure.nodeHash == node.Zero {
			exits = append(exits, failure.ip)
		}
	}
	return exits
}

// recordExitFailure keeps the latest observation for this destination and exit.
// A second distinct node within the window starts the cooldown.
func (l *Lease) recordExitFailure(key string, ip netip.Addr, hash node.Hash, now time.Time) bool {
	next := &[maxRecentExitFailures]leaseExitFailure{{
		target: key, ip: ip, nodeHash: hash, untilNs: now.Add(exitFailureCooldown).UnixNano(),
	}}
	if l.exitFailures != nil {
		nowNs := now.UnixNano()
		n := 1
		for _, failure := range l.exitFailures {
			if failure.untilNs <= nowNs {
				continue
			}
			if failure.target == key && failure.ip == ip {
				if failure.nodeHash != hash {
					next[0].nodeHash = node.Zero
				}
			} else if n < len(next) {
				next[n] = failure
				n++
			}
		}
	}
	l.exitFailures = next
	return next[0].nodeHash == node.Zero
}

func (l *Lease) clearExitFailure(target string, ip netip.Addr) bool {
	if l.exitFailures == nil || target == "" {
		return false
	}
	key := failoverTargetKey(target)
	for i, failure := range l.exitFailures {
		if failure.target == key && failure.ip == ip {
			next := *l.exitFailures
			copy(next[i:], next[i+1:])
			next[len(next)-1] = leaseExitFailure{}
			l.exitFailures = nil
			if next[0].target != "" {
				l.exitFailures = &next
			}
			return true
		}
	}
	return false
}

// AlternateRoutes prefers a lease another request has already established,
// then the original exit, then bounded samples from the platform. Exits on
// cooldown for this target are fallback candidates.
func (r *Router) AlternateRoutes(ctx context.Context, account string, first RouteResult, target string) iter.Seq[RouteResult] {
	return func(yield func(RouteResult) bool) {
		plat, ok := r.pool.GetPlatform(first.PlatformID)
		if !ok {
			return
		}
		state, ok := r.states.Load(plat.ID)
		if !ok {
			return
		}
		domain := netutil.ExtractDomain(target)
		tried := map[node.Hash]struct{}{first.NodeHash: {}}
		for ctx.Err() == nil {
			var route RouteResult
			var found bool
			var avoid []netip.Addr
			if account != "" {
				now := time.Now()
				if current, ok := state.Leases.GetLease(account); ok && !current.IsExpired(now) {
					avoid = current.failedExits(target, now)
					route, found = r.currentLeaseRoute(plat, current, tried, avoid)
				}
			}
			if !found && !slices.Contains(avoid, first.EgressIP) {
				hash, sameIP := chooseSameIPRotationCandidate(plat, r.pool, first.EgressIP, domain, r.authorities(), r.p2cWindow(), tried)
				if sameIP {
					tried[hash] = struct{}{}
					route, found = r.alternateRoute(plat, hash)
					found = found && route.EgressIP == first.EgressIP
				}
			}
			if !found {
				route, found = r.pickAlternate(plat, state, domain, tried, avoid)
			}
			if !found && len(avoid) > 0 {
				route, found = r.pickAlternate(plat, state, domain, tried, nil)
			}
			if !found || ctx.Err() != nil {
				return
			}
			if current, ok := r.pool.GetPlatform(plat.ID); !ok || current != plat {
				return
			}
			tried[route.NodeHash] = struct{}{}
			if r.nodeTagResolver != nil {
				route.NodeTag = r.nodeTagResolver(route.NodeHash)
			}
			if !yield(route) {
				return
			}
		}
	}
}

func (r *Router) currentLeaseRoute(plat *platform.Platform, current Lease, tried map[node.Hash]struct{}, avoid []netip.Addr) (RouteResult, bool) {
	if current.needsRotation || slices.Contains(avoid, current.EgressIP) {
		return RouteResult{}, false
	}
	if _, attempted := tried[current.NodeHash]; attempted {
		return RouteResult{}, false
	}
	route, ok := r.alternateRoute(plat, current.NodeHash)
	if !ok || route.EgressIP != current.EgressIP {
		return RouteResult{}, false
	}
	route.observeLease(current)
	return route, true
}

const (
	alternateSampleLimit = 16
	smallRoutableView    = 32
)

func (r *Router) pickAlternate(plat *platform.Platform, state *PlatformRoutingState, domain string, tried map[node.Hash]struct{}, avoid []netip.Addr) (RouteResult, bool) {
	view := plat.View()
	if view.Size() == 0 {
		return RouteResult{}, false
	}
	var candidates [2]RouteResult
	n := 0
	consider := func(hash node.Hash) {
		if _, attempted := tried[hash]; attempted || (n > 0 && hash == candidates[0].NodeHash) {
			return
		}
		if route, ok := r.alternateRoute(plat, hash); ok && !slices.Contains(avoid, route.EgressIP) {
			candidates[n] = route
			n++
		}
	}
	rng := randomRouteRNGPool.Get().(*rand.Rand)
	defer randomRouteRNGPool.Put(rng)
	for i := 0; i < alternateSampleLimit && n < len(candidates); i++ {
		if hash, ok := view.RandomPick(rng); ok {
			consider(hash)
		}
	}
	// Ensure a lone eligible node in a small pool is not missed by sampling.
	if n < len(candidates) && view.Size() <= smallRoutableView {
		var hashes [smallRoutableView]node.Hash
		size := 0
		view.Range(func(hash node.Hash) bool {
			hashes[size] = hash
			size++
			return size < len(hashes)
		})
		for _, hash := range hashes[:size] {
			consider(hash)
			if n == len(candidates) {
				break
			}
		}
	}
	// A large cooled exit can dominate node sampling even when another exit
	// is routable. Use the egress index to find candidates outside it.
	if n == 0 && len(avoid) > 0 {
		for _, hash := range plat.EgressNodesOutside(avoid, alternateSampleLimit) {
			consider(hash)
			if n == len(candidates) {
				break
			}
		}
	}
	if n == 2 && preferRoute(candidates[1].NodeHash, candidates[0].NodeHash, plat, state.IPLoadStats, r.pool, domain, r.authorities(), r.p2cWindow()) {
		return candidates[1], true
	}
	return candidates[0], n > 0
}

func (r *Router) alternateRoute(plat *platform.Platform, hash node.Hash) (RouteResult, bool) {
	if !plat.View().Contains(hash) {
		return RouteResult{}, false
	}
	entry, ok := r.pool.GetEntry(hash)
	if !ok || !entry.IsHealthy() {
		return RouteResult{}, false
	}
	ip := entry.GetEgressIP()
	if !ip.IsValid() {
		return RouteResult{}, false
	}
	return withPlatformContext(plat, RouteResult{NodeHash: hash, EgressIP: ip}), true
}

type leaseBinding struct {
	nodeHash    node.Hash
	egressIP    netip.Addr
	createdAtNs int64
	expiryNs    int64
	revision    uint64
}

func (route *RouteResult) observeLease(current Lease) {
	route.binding = leaseBinding{
		nodeHash:    current.NodeHash,
		egressIP:    current.EgressIP,
		createdAtNs: current.CreatedAtNs,
		expiryNs:    current.ExpiryNs,
		revision:    current.bindingRevision,
	}
}

func (route RouteResult) matchesLease(current Lease, now time.Time) bool {
	binding := route.binding
	return !current.IsExpired(now) && current.NodeHash == binding.nodeHash &&
		current.EgressIP == binding.egressIP && current.CreatedAtNs == binding.createdAtNs &&
		current.ExpiryNs == binding.expiryNs && current.bindingRevision == binding.revision
}

// HasLeaseBinding reports whether this route observed an active sticky lease.
func (route RouteResult) HasLeaseBinding() bool {
	return route.binding.expiryNs != 0
}

// NoteLeaseFailure makes the next request reconsider the active binding.
// A target scopes single-exit failure evidence to that destination.
func (r *Router) NoteLeaseFailure(account, target string, route RouteResult) {
	if account == "" || !route.HasLeaseBinding() || route.NodeHash != route.binding.nodeHash || route.EgressIP != route.binding.egressIP {
		return
	}
	state, ok := r.states.Load(route.PlatformID)
	if !ok {
		return
	}
	state.Leases.leases.Compute(account, func(current Lease, loaded bool) (Lease, xsync.ComputeOp) {
		now := time.Now()
		if !loaded || !route.matchesLease(current, now) {
			return current, xsync.CancelOp
		}
		if target != "" {
			if current.recordExitFailure(failoverTargetKey(target), route.EgressIP, route.NodeHash, now) {
				return current, xsync.UpdateOp
			}
		} else if current.needsRotation {
			return current, xsync.CancelOp
		}
		current.needsRotation = true
		return current, xsync.UpdateOp
	})
}

// NoteExitFailure records a short, destination-specific cooldown after the
// request spent its connection attempts on one exit. The bound node is kept
// until a subsequent route has connected successfully.
func (r *Router) NoteExitFailure(account, target string, route RouteResult, ip netip.Addr) {
	if account == "" || target == "" || !route.HasLeaseBinding() || !ip.IsValid() {
		return
	}
	state, ok := r.states.Load(route.PlatformID)
	if !ok {
		return
	}
	key := failoverTargetKey(target)
	state.Leases.leases.Compute(account, func(current Lease, loaded bool) (Lease, xsync.ComputeOp) {
		now := time.Now()
		if !loaded || !route.matchesLease(current, now) {
			return current, xsync.CancelOp
		}
		current.recordExitFailure(key, ip, node.Zero, now)
		return current, xsync.UpdateOp
	})
}

// CommitFailover confirms the connected route only while the observed binding
// is still current, preserving its TTL for same-exit changes.
func (r *Router) CommitFailover(account, target string, first, connected RouteResult) {
	if account == "" || !first.HasLeaseBinding() || first.PlatformID != connected.PlatformID {
		return
	}
	plat, ok := r.pool.GetPlatform(first.PlatformID)
	if !ok {
		return
	}
	state, ok := r.states.Load(plat.ID)
	if !ok {
		return
	}
	state.Leases.leases.Compute(account, func(current Lease, loaded bool) (Lease, xsync.ComputeOp) {
		now := time.Now()
		if !loaded || !first.matchesLease(current, now) {
			return current, xsync.CancelOp
		}
		clearedFailure := current.clearExitFailure(target, connected.EgressIP)
		if current.NodeHash == connected.NodeHash && current.EgressIP == connected.EgressIP {
			if !current.needsRotation && !clearedFailure {
				return current, xsync.CancelOp
			}
			current.needsRotation = false
			return current, xsync.UpdateOp
		}
		entry, ok := r.pool.GetEntry(connected.NodeHash)
		if !ok || !entry.IsHealthy() || !plat.View().Contains(connected.NodeHash) || entry.GetEgressIP() != connected.EgressIP {
			return current, xsync.CancelOp
		}
		return r.replaceLeaseRoute(plat, state, account, current, connected, now), xsync.UpdateOp
	})
}
