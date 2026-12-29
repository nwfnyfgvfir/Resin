package service

import (
	"encoding/base64"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Resinat/Resin/internal/geoip"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/probe"
	"github.com/Resinat/Resin/internal/subscription"
)

const nodeExportFilename = "resin-nodes-subscription.txt"

// ------------------------------------------------------------------
// Nodes
// ------------------------------------------------------------------

type NodeRegionCounts struct {
	Regions map[string]int `json:"regions"`
	Unknown int            `json:"unknown"`
}

// NodeRegions counts each pool entry once, including disabled and unhealthy
// nodes. Entries sharing an egress IP are still separate nodes.
func (s *ControlPlaneService) NodeRegions() NodeRegionCounts {
	counts := NodeRegionCounts{Regions: make(map[string]int)}
	var lookup func(netip.Addr) string
	if s.GeoIP != nil {
		lookup = s.GeoIP.Lookup
	}
	s.Pool.Range(func(_ node.Hash, entry *node.NodeEntry) bool {
		region := strings.ToLower(entry.GetRegion(lookup))
		if region == "" {
			counts.Unknown++
		} else {
			counts.Regions[region]++
		}
		return true
	})
	return counts
}

// NodeFilters holds query filters for listing nodes.
type NodeFilters struct {
	PlatformID     *string
	SubscriptionID *string
	Enabled        *bool
	Region         *string
	CircuitOpen    *bool
	HasOutbound    *bool
	EgressIP       *string
	ASCategory     string
	ProbedSince    *time.Time
	TagKeyword     *string
}

// ListNodes returns nodes from the pool with optional filters.
func (s *ControlPlaneService) ListNodes(filters NodeFilters) ([]NodeSummary, error) {
	switch filters.ASCategory {
	case "", "isp", "hosting":
	default:
		return nil, invalidArg("as_category must be isp or hosting")
	}

	var subLookup node.SubLookupFunc
	if s != nil && s.Pool != nil {
		subLookup = s.Pool.MakeSubLookup()
	}

	// If platform_id filter, get the platform view.
	var platformView map[node.Hash]struct{}
	if filters.PlatformID != nil {
		plat, ok := s.Pool.GetPlatform(*filters.PlatformID)
		if !ok {
			return nil, notFound("platform not found")
		}
		platformView = make(map[node.Hash]struct{}, plat.View().Size())
		plat.View().Range(func(h node.Hash) bool {
			platformView[h] = struct{}{}
			return true
		})
	}

	var subNodes map[node.Hash]struct{}
	if filters.SubscriptionID != nil {
		sub := s.SubMgr.Lookup(*filters.SubscriptionID)
		if sub == nil {
			return nil, notFound("subscription not found")
		}
		subNodes = make(map[node.Hash]struct{})
		sub.ManagedNodes().RangeNodes(func(h node.Hash, managed subscription.ManagedNode) bool {
			if managed.Evicted {
				return true
			}
			subNodes[h] = struct{}{}
			return true
		})
	}

	var result []NodeSummary
	appendIfMatched := func(h node.Hash, entry *node.NodeEntry) {
		if !s.nodeEntryMatchesFilters(entry, filters, subLookup) {
			return
		}
		result = append(result, s.nodeEntryToSummary(h, entry))
	}

	appendIfMatchedHash := func(h node.Hash) {
		entry, ok := s.Pool.GetEntry(h)
		if !ok {
			return
		}
		appendIfMatched(h, entry)
	}

	switch {
	case platformView != nil && subNodes != nil:
		// Iterate the smaller candidate set, then intersect by membership.
		if len(platformView) <= len(subNodes) {
			for h := range platformView {
				if _, ok := subNodes[h]; !ok {
					continue
				}
				appendIfMatchedHash(h)
			}
		} else {
			for h := range subNodes {
				if _, ok := platformView[h]; !ok {
					continue
				}
				appendIfMatchedHash(h)
			}
		}
	case platformView != nil:
		for h := range platformView {
			appendIfMatchedHash(h)
		}
	case subNodes != nil:
		for h := range subNodes {
			appendIfMatchedHash(h)
		}
	default:
		s.Pool.Range(func(h node.Hash, entry *node.NodeEntry) bool {
			appendIfMatched(h, entry)
			return true
		})
	}

	if result == nil {
		result = []NodeSummary{}
	}
	// Resolve only candidates that passed the other filters. The API must
	// compute totals and paginate the matching set, not just the current page.
	if filters.ASCategory != "" {
		s.EnrichNodeNetworks(result)
		result = slices.DeleteFunc(result, func(n NodeSummary) bool {
			return n.ASCategory != filters.ASCategory
		})
	}
	return result, nil
}

func (s *ControlPlaneService) nodeEntryMatchesFilters(
	entry *node.NodeEntry,
	filters NodeFilters,
	subLookup node.SubLookupFunc,
) bool {
	// Enabled/disabled filter.
	if filters.Enabled != nil {
		enabled := true
		if subLookup != nil {
			enabled = entry.HasEnabledSubscription(subLookup)
		}
		if enabled != *filters.Enabled {
			return false
		}
	}

	// Node tag fuzzy search filter.
	if filters.TagKeyword != nil {
		keyword := strings.ToLower(strings.TrimSpace(*filters.TagKeyword))
		if keyword != "" {
			matched := false
			for _, subID := range entry.SubscriptionIDs() {
				sub := s.SubMgr.Lookup(subID)
				if sub == nil {
					continue
				}
				managed, ok := sub.ManagedNodes().LoadNode(entry.Hash)
				if !ok {
					continue
				}
				tags := managed.Tags
				for _, tag := range tags {
					displayTag := sub.Name() + "/" + tag
					if strings.Contains(strings.ToLower(displayTag), keyword) {
						matched = true
						break
					}
				}
				if matched {
					break
				}
			}
			if !matched {
				return false
			}
		}
	}

	// Region filter.
	if filters.Region != nil {
		region := entry.GetRegion(nil)
		if s.GeoIP != nil {
			region = entry.GetRegion(s.GeoIP.Lookup)
		}
		if region == "" || region != *filters.Region {
			return false
		}
	}
	// Circuit open filter.
	if filters.CircuitOpen != nil {
		if entry.IsCircuitOpen() != *filters.CircuitOpen {
			return false
		}
	}
	// Has outbound filter.
	if filters.HasOutbound != nil {
		if entry.HasOutbound() != *filters.HasOutbound {
			return false
		}
	}
	// Egress IP filter.
	if filters.EgressIP != nil {
		egressIP := entry.GetEgressIP()
		if !egressIP.IsValid() || egressIP.String() != *filters.EgressIP {
			return false
		}
	}
	// Probed since filter.
	if filters.ProbedSince != nil {
		lastUpdate := entry.LastLatencyProbeAttempt.Load()
		if lastUpdate < filters.ProbedSince.UnixNano() {
			return false
		}
	}
	return true
}

func (s *ControlPlaneService) egressNetwork(ip string) geoip.Network {
	if s.GeoIP == nil || ip == "" {
		return geoip.Network{}
	}
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return geoip.Network{}
	}
	return s.GeoIP.LookupNetwork(addr)
}

func (n *NodeSummary) setNetwork(network geoip.Network) {
	n.ASN = network.ASN
	n.ASOrganization = network.Organization
	n.ASCategory = network.Category
}

// EnrichNodeNetworks resolves each distinct egress IP once per request.
func (s *ControlPlaneService) EnrichNodeNetworks(nodes []NodeSummary) {
	if s.GeoIP == nil || len(nodes) == 0 {
		return
	}
	seen := make(map[string]geoip.Network)
	for i := range nodes {
		ip := nodes[i].EgressIP
		network, ok := seen[ip]
		if !ok {
			network = s.egressNetwork(ip)
			seen[ip] = network
		}
		nodes[i].setNetwork(network)
	}
}

// GetNode returns a single node by hash.
func (s *ControlPlaneService) GetNode(hashStr string) (*NodeSummary, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	entry, ok := s.Pool.GetEntry(h)
	if !ok {
		return nil, notFound("node not found")
	}
	ns := s.nodeEntryToSummary(h, entry)
	ns.setNetwork(s.egressNetwork(ns.EgressIP))
	return &ns, nil
}

// ExportNodes exports selected nodes as a base64-wrapped URI subscription text.
func (s *ControlPlaneService) ExportNodes(hashStrs []string) (string, error) {
	if len(hashStrs) == 0 {
		return "", invalidArg("node_hashes: must contain at least one node hash")
	}
	items := make([]string, 0, len(hashStrs))
	for i, hashStr := range hashStrs {
		h, err := node.ParseHex(hashStr)
		if err != nil {
			return "", invalidArg("node_hashes[" + strconv.Itoa(i) + "]: invalid format")
		}
		entry, ok := s.Pool.GetEntry(h)
		if !ok {
			return "", notFound("node_hashes[" + strconv.Itoa(i) + "]: node not found")
		}
		uri, err := subscription.ExportNodeAsURI(entry.RawOptions)
		if err != nil {
			return "", invalidArg("node_hashes[" + strconv.Itoa(i) + "]: " + err.Error())
		}
		items = append(items, uri)
	}
	payload := strings.Join(items, "\n")
	return base64.StdEncoding.EncodeToString([]byte(payload)), nil
}

// ProbeEgress triggers a synchronous egress probe and returns results.
func (s *ControlPlaneService) ProbeEgress(hashStr string) (*probe.EgressProbeResult, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	entry, ok := s.Pool.GetEntry(h)
	if !ok {
		return nil, notFound("node not found")
	}
	result, err := s.ProbeMgr.ProbeEgressSync(h)
	if err != nil {
		return nil, internal("egress probe failed", err)
	}
	result.Region = entry.GetRegion(nil)
	if s.GeoIP != nil {
		result.Region = entry.GetRegion(s.GeoIP.Lookup)
	}
	return result, nil
}

// ProbeLatency triggers a synchronous latency probe and returns results.
func (s *ControlPlaneService) ProbeLatency(hashStr string) (*probe.LatencyProbeResult, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	if _, ok := s.Pool.GetEntry(h); !ok {
		return nil, notFound("node not found")
	}
	result, err := s.ProbeMgr.ProbeLatencySync(h)
	if err != nil {
		return nil, internal("latency probe failed", err)
	}
	return result, nil
}
