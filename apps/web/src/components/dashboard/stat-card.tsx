import { Card, CardContent, CardHeader, CardTitle } from '@kukan/ui'

interface StatCardProps {
  label: string
  value?: number
}

export function StatCard({ label, value }: StatCardProps) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-3xl font-bold">{value ?? '-'}</p>
      </CardContent>
    </Card>
  )
}
