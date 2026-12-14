package subscription

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/sagernet/sing/common/byteformats"
)

func parseExtendedProxyURI(line string) (ParsedNode, bool) {
	u, err := url.Parse(line)
	if err != nil || !isProxyURIPathAllowed(u.Path) {
		return ParsedNode{}, false
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return ParsedNode{}, false
	}
	server := strings.TrimSpace(u.Hostname())
	if server == "" {
		return ParsedNode{}, false
	}
	scheme := strings.ToLower(u.Scheme)
	port, validPort := parseRequiredURIPort(u)
	if u.Port() == "" {
		switch scheme {
		case "anytls":
			port, validPort = 443, true
		case "ssh":
			port, validPort = 22, true
		}
	}
	if !validPort || port == 0 {
		return ParsedNode{}, false
	}
	if scheme == "wireguard" || scheme == "wg" {
		return parseWireGuardURI(u, query, server, port)
	}

	outbound := map[string]any{
		"type":        scheme,
		"tag":         defaultTag(u.Fragment, scheme, server, port),
		"server":      server,
		"server_port": port,
	}
	userinfo := proxyURIUserInfo(u.User)
	switch scheme {
	case "anytls":
		if userinfo == "" {
			return ParsedNode{}, false
		}
		outbound["password"] = userinfo
		outbound["tls"] = tlsFromProxyURI(query, server)
		for _, key := range []string{"idle_session_check_interval", "idle_session_timeout"} {
			raw := firstNonEmpty(query.Get(key), query.Get(strings.ReplaceAll(key, "_", "-")))
			if duration, ok := normalizeDurationValue(raw, "s"); ok {
				outbound[key] = duration
			}
		}
		if count, err := strconv.ParseUint(firstNonEmpty(query.Get("min_idle_session"), query.Get("min-idle-session")), 10, 31); err == nil {
			outbound["min_idle_session"] = count
		}
	case "tuic":
		id, password, ok := strings.Cut(userinfo, ":")
		if !ok {
			return ParsedNode{}, false
		}
		parsedID, err := uuid.Parse(id)
		if err != nil {
			return ParsedNode{}, false
		}
		outbound["uuid"] = parsedID.String()
		outbound["password"] = password
		outbound["tls"] = tlsFromProxyURI(query, server)
		if congestion := firstNonEmpty(query.Get("congestion_control"), query.Get("congestion-controller")); congestion != "" {
			outbound["congestion_control"] = strings.ToLower(strings.TrimSpace(congestion))
		}
		if relay := firstNonEmpty(query.Get("udp_relay_mode"), query.Get("udp-relay-mode")); relay != "" {
			outbound["udp_relay_mode"] = strings.ToLower(strings.TrimSpace(relay))
		}
		if queryBool(query, "zero_rtt_handshake", "zero-rtt-handshake", "reduce-rtt") {
			outbound["zero_rtt_handshake"] = true
		}
		if queryBool(query, "udp_over_stream", "udp-over-stream") {
			outbound["udp_over_stream"] = true
		}
		if heartbeat, ok := normalizeDurationValue(firstNonEmpty(query.Get("heartbeat"), query.Get("heartbeat_interval")), "ms"); ok {
			outbound["heartbeat"] = heartbeat
		}
	case "hysteria":
		if !setHysteriaURIOptions(outbound, query, server, userinfo) {
			return ParsedNode{}, false
		}
	case "ssh":
		if u.User.Username() == "" {
			return ParsedNode{}, false
		}
		outbound["user"] = u.User.Username()
		if password, ok := u.User.Password(); ok {
			outbound["password"] = password
		}
		if hostKeys := splitCommaList(firstNonEmpty(query.Get("host_key"), query.Get("host-key"))); len(hostKeys) > 0 {
			outbound["host_key"] = hostKeys
		}
	default:
		return ParsedNode{}, false
	}
	return buildParsedNode(outbound)
}

func exportExtendedProxyURI(scheme string, outbound map[string]any) (string, error) {
	server, port, err := exportNodeEndpoint(outbound)
	if err != nil {
		return "", err
	}
	u := &url.URL{
		Scheme:   scheme,
		Host:     exportHostPort(server, port),
		Fragment: exportNodeTag(outbound, scheme, server, port),
	}
	query := url.Values{}
	password := getString(outbound, "password")
	switch scheme {
	case "anytls":
		if strings.TrimSpace(password) == "" {
			return "", fmt.Errorf("anytls outbound missing password")
		}
		u.User = url.User(password)
		u.Path = "/"
		for _, key := range []string{"idle_session_check_interval", "idle_session_timeout"} {
			if value := getString(outbound, key); value != "" {
				query.Set(key, value)
			}
		}
		if value := getString(outbound, "min_idle_session"); value != "" {
			if _, err := strconv.ParseUint(value, 10, 31); err != nil {
				return "", fmt.Errorf("invalid anytls min_idle_session")
			}
			query.Set("min_idle_session", value)
		}
	case "tuic":
		id, err := uuid.Parse(getString(outbound, "uuid"))
		if err != nil || password == "" {
			return "", fmt.Errorf("tuic share URI requires a valid UUID and password")
		}
		u.User = url.UserPassword(id.String(), password)
		for _, key := range []string{"congestion_control", "udp_relay_mode", "heartbeat"} {
			if value := getString(outbound, key); value != "" {
				query.Set(key, value)
			}
		}
		for _, key := range []string{"zero_rtt_handshake", "udp_over_stream"} {
			if enabled, _ := getBool(outbound, key); enabled {
				query.Set(key, "1")
			}
		}
	case "hysteria":
		if err := exportHysteriaQuery(outbound, query); err != nil {
			return "", err
		}
	case "ssh":
		for _, key := range []string{"private_key", "private_key_path", "private_key_passphrase", "host_key_algorithms", "client_version"} {
			if len(getStringList(outbound, key)) != 0 {
				return "", fmt.Errorf("ssh share URI cannot represent %s", key)
			}
		}
		user := getString(outbound, "user")
		if user == "" {
			return "", fmt.Errorf("ssh share URI requires a username")
		}
		u.User = url.User(user)
		if password != "" {
			u.User = url.UserPassword(user, password)
		}
		if keys := getStringList(outbound, "host_key"); len(keys) != 0 {
			query.Set("host_key", strings.Join(keys, ","))
		}
	}
	if tls, ok := exportTLSConfig(outbound); ok {
		// Don't silently replace a custom trust policy with system defaults.
		for _, key := range []string{"certificate", "certificate_path", "certificate_public_key_sha256"} {
			if len(getStringList(tls, key)) != 0 {
				return "", fmt.Errorf("%s share URI cannot represent TLS %s", scheme, key)
			}
		}
		if sni := strings.TrimSpace(getString(tls, "server_name")); sni != "" {
			if scheme == "hysteria" {
				query.Set("peer", sni)
			} else {
				query.Set("sni", sni)
			}
		}
		for _, key := range []string{"insecure", "disable_sni"} {
			if enabled, _ := getBool(tls, key); enabled {
				query.Set(key, "1")
			}
		}
		if alpn := exportTLSALPN(tls); alpn != "" {
			query.Set("alpn", alpn)
		}
		if fingerprint := exportTLSFingerprint(tls); fingerprint != "" {
			query.Set("fp", fingerprint)
		}
	}
	u.RawQuery = query.Encode()
	return u.String(), nil
}

func exportHysteriaQuery(outbound map[string]any, query url.Values) error {
	for _, direction := range []string{"up", "down"} {
		mbps, _ := getUint(outbound, direction+"_mbps")
		if rate, ok := outbound[direction]; ok {
			// Use the same unit parser as the sing-box Hysteria dialer.
			raw, err := json.Marshal(rate)
			var speed byteformats.NetworkBytesCompat
			const bytesPerMbps = 1_000_000 / 8
			if err != nil || json.Unmarshal(raw, &speed) != nil || speed.Value()%bytesPerMbps != 0 {
				return fmt.Errorf("hysteria %s rate must be expressible in whole Mbps", direction)
			}
			if speed.Value() > 0 {
				mbps = speed.Value() / bytesPerMbps
			}
		}
		if mbps == 0 || mbps > 1<<31-1 {
			return fmt.Errorf("hysteria share URI requires a positive %s rate in Mbps", direction)
		}
		query.Set(direction+"mbps", strconv.FormatUint(mbps, 10))
	}
	auth := getString(outbound, "auth_str")
	if auth == "" && getString(outbound, "auth") != "" {
		decoded, ok := decodeBase64Relaxed(getString(outbound, "auth"))
		if !ok || !utf8.Valid(decoded) {
			return fmt.Errorf("hysteria share URI requires text authentication")
		}
		auth = string(decoded)
	}
	if auth != "" {
		query.Set("auth", auth)
	}
	if obfs := getString(outbound, "obfs"); obfs != "" {
		query.Set("obfs", "xplus")
		query.Set("obfsParam", obfs)
	}
	if ports := getStringList(outbound, "server_ports"); len(ports) > 0 {
		query.Set("mport", strings.Join(ports, ","))
	}
	if interval := getString(outbound, "hop_interval"); interval != "" {
		query.Set("hopInterval", interval)
	}
	return nil
}

func proxyURIUserInfo(user *url.Userinfo) string {
	if password, ok := user.Password(); ok {
		return user.Username() + ":" + password
	}
	return user.Username()
}

func tlsFromProxyURI(query url.Values, server string) map[string]any {
	name := firstNonEmpty(query.Get("sni"), query.Get("peer"), query.Get("servername"), query.Get("server_name"), server)
	tls := newClashEnabledTLS(name, queryBool(query, "insecure", "allowInsecure", "allow_insecure"), splitALPN(query.Get("alpn")))
	if queryBool(query, "disable_sni", "disable-sni") {
		tls["disable_sni"] = true
	}
	applyUTLSFromValue(tls, firstNonEmpty(query.Get("fp"), query.Get("fingerprint"), query.Get("client-fingerprint")))
	return tls
}

func setHysteriaURIOptions(outbound map[string]any, query url.Values, server, userinfo string) bool {
	if protocol := strings.ToLower(strings.TrimSpace(query.Get("protocol"))); protocol != "" && protocol != "udp" {
		return false
	}
	up, upErr := strconv.ParseUint(firstNonEmpty(query.Get("upmbps"), query.Get("up_mbps"), query.Get("up")), 10, 31)
	down, downErr := strconv.ParseUint(firstNonEmpty(query.Get("downmbps"), query.Get("down_mbps"), query.Get("down")), 10, 31)
	if upErr != nil || downErr != nil || up == 0 || down == 0 {
		return false
	}
	outbound["up_mbps"], outbound["down_mbps"] = up, down
	outbound["tls"] = tlsFromProxyURI(query, server)
	if auth := firstNonEmpty(query.Get("auth"), query.Get("auth_str"), userinfo); auth != "" {
		outbound["auth_str"] = auth
	}

	obfs := strings.ToLower(strings.TrimSpace(query.Get("obfs")))
	if obfs != "" && obfs != "xplus" {
		return false
	}
	if password := firstNonEmpty(query.Get("obfsParam"), query.Get("obfs-param"), query.Get("obfs_password")); password != "" {
		outbound["obfs"] = password
	} else if obfs == "xplus" {
		return false
	}
	if ports := normalizeHysteriaPortList(firstNonEmpty(query.Get("ports"), query.Get("mport"))); len(ports) > 0 {
		outbound["server_ports"] = ports
	}
	if interval, ok := normalizeDurationValue(firstNonEmpty(query.Get("hopInterval"), query.Get("hop-interval"), query.Get("hop_interval")), "s"); ok {
		outbound["hop_interval"] = interval
	}
	return true
}
