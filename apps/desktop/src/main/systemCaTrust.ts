import { getCACertificates, setDefaultCACertificates } from 'node:tls';

setDefaultCACertificates([...new Set([...getCACertificates('default'), ...getCACertificates('system')])]);
