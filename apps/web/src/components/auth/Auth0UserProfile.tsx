import { authClient } from '@/lib/auth-client'

export const Auth0UserProfile = () => {
  const { data: session, isPending: isLoading } = authClient.useSession()
  const user = session?.user

  if (isLoading) {
    return <div>Loading ...</div>
  }

  if (!user) {
    return (
      <div className="py-10 text-center">
        <h2 className="mb-4 text-xl">You are not logged in.</h2>
        <a
          href="/login?redirect=/profile"
          className="inline-block rounded-none bg-primary px-6 py-3 font-semibold text-primary-foreground transition-colors hover:bg-accent"
        >
          Log In to View Profile
        </a>
      </div>
    )
  }

  const displayName = user.fullName ?? user.email

  return (
    <div>
      <div className="mb-6 flex items-center gap-4">
        {user.avatarUrl && (
          <img
            src={user.avatarUrl}
            alt={displayName}
            className="h-20 w-20 rounded-none border-2 border-border"
          />
        )}
        <div>
          <h2 className="text-white text-2xl font-bold">{displayName}</h2>
          <p className="text-muted-foreground">{user.email}</p>
        </div>
      </div>

      <div className="rounded-none border border-border bg-secondary p-6">
        <h3 className="text-white mb-4 text-lg font-semibold">
          User Profile Data
        </h3>
        <pre className="overflow-auto whitespace-pre-wrap font-mono text-xs text-muted-foreground">
          {JSON.stringify(user, null, 2)}
        </pre>
      </div>
    </div>
  )
}
