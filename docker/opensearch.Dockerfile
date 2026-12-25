# Pinned by digest for a reproducible, tamper-evident base (Scorecard
# Pinned-Dependencies). The tag names the version the digest is, and Dependabot
# (docker ecosystem) bumps the two together, so neither goes stale.
FROM opensearchproject/opensearch:3.10.1@sha256:e4376b22e50c281676aba06a35eefcb28c6481d956ac751c71f2a4551eb4a108

RUN /usr/share/opensearch/bin/opensearch-plugin install --batch analysis-kuromoji
