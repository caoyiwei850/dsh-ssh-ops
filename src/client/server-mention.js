// Draft references retain only a profile ID. Resolve again at send time so a
// rename, disconnect or deletion while the composer is open is reflected.
export function createServerMentionSource(api, hostT) {
  const source = "dsh-ssh-ops-server";
  let loading;
  const list = () => loading ??= api.profileMentionList().finally(() => { loading = undefined; });
  return {
    trigger: "@", name: source, order: 5, showGroupTitle: false,
    async candidates(_session, { query, signal }) {
      if (signal.aborted) return [];
      const { profiles } = await list();
      if (signal.aborted) return [];
      const needle = query.trim().toLowerCase();
      return profiles.map(({ profileId, name, username, host, port }) => ({
        name: profileId, label: name, description: `${username}@${host}:${port}`,
        section: hostT("serverMentionSection"), value: profileId
      })).filter(row => [row.label, row.description, row.value].some(field => field.toLowerCase().includes(needle)))
        .sort((a, b) => a.label.localeCompare(b.label) || a.description.localeCompare(b.description));
    },
    onPick({ candidate }) {
      return { insert: { source, ref: candidate.value, label: candidate.label, clipboardText: `@ssh-profile:${candidate.value}` } };
    },
    codec: {
      clipboardText: ref => `@ssh-profile:${ref}`,
      async serialize(ref, signal) {
        signal?.throwIfAborted();
        const { profiles } = await list();
        signal?.throwIfAborted();
        const profile = profiles.find(row => row.profileId === ref);
        if (!profile) throw new Error(hostT("missingServerMention"));
        const target = profile.connectionId
          ? { connection_id: profile.connectionId }
          : { ssh_connect_profile: { resource: `ssh-profile:${ref}` } };
        return `[SSH server ${JSON.stringify({ name: profile.name, profileId: ref, ...target })}]`;
      }
    }
  };
}
