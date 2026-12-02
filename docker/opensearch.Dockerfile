# Pinned by digest for a reproducible, tamper-evident base (Scorecard
# Pinned-Dependencies). The tag names the version the digest is, and Dependabot
# (docker ecosystem) bumps the two together, so neither goes stale.
FROM opensearchproject/opensearch:3.10.1@sha256:02358b2be62b268a404a54581184d027ac0dfa8f875be15fe4c4fa3f8884f464

RUN /usr/share/opensearch/bin/opensearch-plugin install --batch analysis-kuromoji
