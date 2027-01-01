const { validateHeaderName, validateHeaderValue } = require('node:http');

function normalizeSourceMapping(mapping) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
        throw new Error('Invalid source mapping object');
    }

    // Longest matching URL path wins; equal bases retain JSON order.
    return Object.values(mapping).map(entry => {
        if (!entry || typeof entry.baseUrl !== 'string') {
            throw new Error('Every sourceMapping entry needs a baseUrl');
        }
        const base = new URL(entry.baseUrl);
        if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
            base.search || base.hash) throw new Error('Invalid mapping baseUrl');
        const headers = Object.create(null);
        for (const [name, value] of Object.entries(entry)) {
            if (name === 'baseUrl' || value == null ||
                (typeof value === 'string' && !value.trim())) continue;
            if (!['string', 'number', 'boolean'].includes(typeof value)) {
                throw new Error('Header values must be scalar');
            }
            validateHeaderName(name);
            validateHeaderValue(name, String(value));
            headers[name] = String(value);
        }
        return {
            origin: base.origin,
            path: base.pathname.replace(/\/+$/, ''),
            headers
        };
    }).sort((a, b) => b.path.length - a.path.length);
}

function getHeaders(url, mapping) {
    const target = new URL(url);
    const match = mapping.find(entry => entry.origin === target.origin &&
        (!entry.path || target.pathname === entry.path ||
            target.pathname.startsWith(entry.path + '/')));
    return match ? { ...match.headers } : {};
}

module.exports = { normalizeSourceMapping, getHeaders };
