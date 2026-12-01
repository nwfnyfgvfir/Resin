package platform

import (
	"net/netip"
	"regexp"
	"slices"
	"sync"
	"sync/atomic"

	"github.com/Resinat/Resin/internal/node"
)

// DefaultPlatformID is the well-known UUID of the built-in Default platform.
const DefaultPlatformID = "00000000-0000-0000-0000-000000000000"

// DefaultPlatformName is the built-in platform name.
const DefaultPlatformName = "Default"

// GeoLookupFunc resolves an IP address to a lowercase ISO country code.
type GeoLookupFunc func(netip.Addr) string

// PoolRangeFunc iterates all nodes in the global pool.
type PoolRangeFunc func(fn func(node.Hash, *node.NodeEntry) bool)

// GetEntryFunc retrieves a node entry from the global pool by hash.
type GetEntryFunc func(node.Hash) (*node.NodeEntry, bool)

// Platform represents a routing platform with its filtered routable view.
type Platform struct {
	ID   string
	Name string

	// Filter configuration.
	RegexFilters  node.TagFilter
	RegionFilters []string // lowercase ISO codes, supports negation "!xx"

	// Other config fields.
	StickyTTLNs                      int64
	ReverseProxyMissAction           string
	ReverseProxyEmptyAccountBehavior string
	ReverseProxyFixedAccountHeader   string
	ReverseProxyFixedAccountHeaders  []string
	AllocationPolicy                 AllocationPolicy
	PassiveCircuitBreakerDisabled    bool

	viewUpdateMu sync.Mutex
	view         atomic.Pointer[platformView]
}

type platformView struct {
	nodes           *RoutableView
	egressMu        sync.RWMutex
	nodesByEgressIP map[netip.Addr][]node.Hash
	egressPositions map[node.Hash]egressPosition
}

type egressPosition struct {
	ip    netip.Addr
	index int
}

// NewPlatform creates a Platform with an empty routable view.
// The regex slice is treated as MUST rules for compatibility with internal callers.
func NewPlatform(id, name string, regexFilters []*regexp.Regexp, regionFilters []string) *Platform {
	return NewPlatformWithTagFilter(id, name, node.TagFilter{Must: regexFilters}, regionFilters)
}

// NewPlatformWithTagFilter creates a Platform with compiled line-oriented tag rules.
func NewPlatformWithTagFilter(id, name string, regexFilters node.TagFilter, regionFilters []string) *Platform {
	p := &Platform{ID: id, Name: name, RegexFilters: regexFilters, RegionFilters: regionFilters}
	p.view.Store(newPlatformView())
	return p
}

func newPlatformView() *platformView {
	return &platformView{
		nodes:           NewRoutableView(),
		nodesByEgressIP: make(map[netip.Addr][]node.Hash),
		egressPositions: make(map[node.Hash]egressPosition),
	}
}

// View returns the platform's routable view as a read-only interface.
// External callers cannot Add/Remove/Clear — only FullRebuild and NotifyDirty can mutate.
func (p *Platform) View() ReadOnlyView {
	return p.view.Load().nodes
}

// EgressNodes returns a snapshot of the routable nodes indexed for ip.
func (p *Platform) EgressNodes(ip netip.Addr) []node.Hash {
	if !ip.IsValid() {
		return nil
	}
	view := p.view.Load()
	view.egressMu.RLock()
	defer view.egressMu.RUnlock()
	return slices.Clone(view.nodesByEgressIP[ip])
}

// EgressNodesOutside returns a bounded set of candidates without scanning the
// nodes in excluded exit buckets.
func (p *Platform) EgressNodesOutside(excluded []netip.Addr, limit int) []node.Hash {
	if limit <= 0 {
		return nil
	}
	view := p.view.Load()
	view.egressMu.RLock()
	defer view.egressMu.RUnlock()
	var candidates []node.Hash
	for ip, nodes := range view.nodesByEgressIP {
		if slices.Contains(excluded, ip) {
			continue
		}
		n := min(limit-len(candidates), len(nodes))
		candidates = append(candidates, nodes[:n]...)
		if len(candidates) == limit {
			break
		}
	}
	return candidates
}

// FullRebuild publishes the routable set and the egress index together. Dirty
// updates wait for publication and re-evaluate against the latest node state.
func (p *Platform) FullRebuild(
	poolRange PoolRangeFunc,
	subLookup node.SubLookupFunc,
	geoLookup GeoLookupFunc,
) {
	p.viewUpdateMu.Lock()
	defer p.viewUpdateMu.Unlock()

	next := newPlatformView()
	poolRange(func(h node.Hash, entry *node.NodeEntry) bool {
		next.setRoutableIP(h, p.evaluateNode(entry, subLookup, geoLookup))
		return true
	})
	p.view.Store(next)
}

// NotifyDirty re-evaluates a single node and adds/removes it from the view.
func (p *Platform) NotifyDirty(
	h node.Hash,
	getEntry GetEntryFunc,
	subLookup node.SubLookupFunc,
	geoLookup GeoLookupFunc,
) {
	p.viewUpdateMu.Lock()
	defer p.viewUpdateMu.Unlock()

	entry, ok := getEntry(h)
	var ip netip.Addr
	if ok {
		ip = p.evaluateNode(entry, subLookup, geoLookup)
	}
	view := p.view.Load()
	view.egressMu.Lock()
	defer view.egressMu.Unlock()
	view.setRoutableIP(h, ip)
}

// setRoutableIP updates both indexes. Callers modifying a published view hold egressMu.
func (v *platformView) setRoutableIP(h node.Hash, ip netip.Addr) {
	if pos, ok := v.egressPositions[h]; ok {
		if pos.ip == ip {
			return
		}
		bucket := v.nodesByEgressIP[pos.ip]
		last := len(bucket) - 1
		if pos.index != last {
			moved := bucket[last]
			bucket[pos.index] = moved
			v.egressPositions[moved] = pos
		}
		if last == 0 {
			delete(v.nodesByEgressIP, pos.ip)
		} else {
			v.nodesByEgressIP[pos.ip] = bucket[:last]
		}
		delete(v.egressPositions, h)
	}
	if !ip.IsValid() {
		v.nodes.Remove(h)
		return
	}
	bucket := v.nodesByEgressIP[ip]
	v.egressPositions[h] = egressPosition{ip: ip, index: len(bucket)}
	v.nodesByEgressIP[ip] = append(bucket, h)
	v.nodes.Add(h)
}

// evaluateNode returns the indexed egress IP if the node is routable.
func (p *Platform) evaluateNode(
	entry *node.NodeEntry,
	subLookup node.SubLookupFunc,
	geoLookup GeoLookupFunc,
) netip.Addr {
	// 0. Disabled nodes are never routable.
	if entry.IsDisabledBySubscriptions(subLookup) {
		return netip.Addr{}
	}

	// 1. Healthy for routing (outbound ready + circuit not open).
	if !entry.IsHealthy() {
		return netip.Addr{}
	}

	// 2. Tag regex match.
	if !entry.MatchTagFilter(p.RegexFilters, subLookup) {
		return netip.Addr{}
	}

	// 3. Egress IP must be known.
	egressIP := entry.GetEgressIP()
	if !egressIP.IsValid() {
		return netip.Addr{}
	}

	// 4. Region filter (when configured).
	if len(p.RegionFilters) > 0 {
		region := entry.GetRegion(geoLookup)
		if !MatchRegionFilter(region, p.RegionFilters) {
			return netip.Addr{}
		}
	}

	// 5. Has at least one latency record.
	if !entry.HasLatency() {
		return netip.Addr{}
	}

	return egressIP
}

// MatchRegionFilter applies include/exclude region filters.
// Positive entries (xx) build an include set; negative entries (!xx) build an exclude set.
// Unknown regions never match when region filters are configured.
// Final result is: region known AND (include empty OR region in include) AND (region not in exclude).
func MatchRegionFilter(region string, filters []string) bool {
	if len(filters) == 0 {
		return true
	}
	if region == "" {
		return false
	}

	included := false
	hasInclude := false

	for _, filter := range filters {
		if len(filter) > 0 && filter[0] == '!' {
			if region == filter[1:] {
				return false
			}
			continue
		}
		hasInclude = true
		if region == filter {
			included = true
		}
	}

	if hasInclude && !included {
		return false
	}
	return true
}
