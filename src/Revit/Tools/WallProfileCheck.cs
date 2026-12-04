using System.Globalization;

namespace RevitBridge.Tools;

/// <summary>
/// Revit-independent checks for profile walls: Revit may reshape a requested profile (for example by tying
/// the wall to a top level), and create_walls compares the result with the request using these helpers.
/// All lengths are in feet. Every "within tolerance" test is written so that NaN counts as a mismatch.
/// </summary>
internal static class WallProfileCheck
{
    /// <summary>
    /// 2.0 mm in feet, used for every comparison. The input check accepts each vertex up to Revit's short-curve
    /// tolerance (0.78 mm) off the wall plane on either side, and Revit puts the sketch on one plane of its own,
    /// so a correct wall can differ from the request by more than that. 2 mm is not a strict bound for such
    /// input. Measured in Revit 2027: coordinates rounded to whole millimetres stayed below 1 mm and profiles of
    /// up to 10 vertices below 2 mm; stepped profiles of 12 or more vertices with offsets at the limit that
    /// alternate with height reached 2.5 mm and fail the check. A profile reshaped by a top constraint was off
    /// by 200 mm or more; a nearly horizontal edge that Revit flattens is off by its own rise.
    /// </summary>
    public const double ToleranceFeet = 2.0 / 304.8;

    /// <summary>Lowest and highest value of <paramref name="z"/>; throws when the sequence is empty.</summary>
    public static (double Min, double Max) ZRange(IEnumerable<double> z)
    {
        double min = double.PositiveInfinity, max = double.NegativeInfinity;
        foreach (double value in z)
        {
            if (value < min) min = value;
            if (value > max) max = value;
        }
        if (double.IsPositiveInfinity(min)) throw new ArgumentException("At least one Z value is required.", nameof(z));
        return (min, max);
    }

    /// <summary>True when <paramref name="deviation"/> is a number above the tolerance (NaN counts as exceeding it).</summary>
    public static bool ExceedsTolerance(double deviation) => !(deviation <= ToleranceFeet);

    /// <summary>
    /// Null when the actual Z range contains the requested range within the tolerance, else the problem sentence
    /// for <see cref="FailureMessage"/>. One-sided on purpose: wall sweeps of the type or curtain mullions can
    /// make the real box larger than the profile, and that must not fail a correct wall.
    /// </summary>
    public static string? DescribeZContainmentMismatch(double requestedMin, double requestedMax, double actualMin, double actualMax)
    {
        // Negated comparisons so that NaN (no measurable result) counts as a mismatch.
        if (!(actualMin <= requestedMin + ToleranceFeet) || !(actualMax >= requestedMax - ToleranceFeet))
            return $"The wall's Z extent {Fmt(actualMin)} to {Fmt(actualMax)} ft does not contain the requested Z range {Fmt(requestedMin)} to {Fmt(requestedMax)} ft.";
        return null;
    }

    /// <summary>True when <paramref name="actual"/> equals <paramref name="requested"/> within the tolerance (NaN never does).</summary>
    public static bool ValuesMatch(double requested, double actual) => Math.Abs(actual - requested) <= ToleranceFeet;

    /// <summary>
    /// Largest of: for each requested vertex, its distance to the nearest actual segment; and for each actual
    /// segment end point, its distance to the nearest edge of the requested closed polygon. A split or merged
    /// collinear edge gives 0, while a moved, cut-off or added corner is detected. Both inputs empty gives 0;
    /// exactly one empty gives positive infinity. NaN input gives NaN.
    /// </summary>
    public static double BoundaryDeviation(IReadOnlyList<(double X, double Y, double Z)> requestedPolygon,
        IReadOnlyList<((double X, double Y, double Z) Start, (double X, double Y, double Z) End)> actualSegments)
    {
        if (requestedPolygon.Count == 0 && actualSegments.Count == 0) return 0;
        if (requestedPolygon.Count == 0 || actualSegments.Count == 0) return double.PositiveInfinity;

        var edges = new List<((double, double, double), (double, double, double))>();
        for (int i = 0; i < requestedPolygon.Count; i++)
            edges.Add((requestedPolygon[i], requestedPolygon[(i + 1) % requestedPolygon.Count]));

        double worst = 0;
        foreach (var vertex in requestedPolygon)
            worst = Math.Max(worst, NearestDistance(vertex, actualSegments.Select(s => (s.Start, s.End))));
        foreach (var segment in actualSegments)
        {
            worst = Math.Max(worst, NearestDistance(segment.Start, edges));
            worst = Math.Max(worst, NearestDistance(segment.End, edges));
        }
        return worst;
    }

    private static double NearestDistance((double X, double Y, double Z) point,
        IEnumerable<((double X, double Y, double Z) Start, (double X, double Y, double Z) End)> segments)
    {
        double nearest = double.PositiveInfinity;
        foreach (var segment in segments)
            nearest = Math.Min(nearest, PointToSegment(point, segment.Start, segment.End));
        return nearest;
    }

    private static double PointToSegment((double X, double Y, double Z) p, (double X, double Y, double Z) a, (double X, double Y, double Z) b)
    {
        double dx = b.X - a.X, dy = b.Y - a.Y, dz = b.Z - a.Z;
        double length2 = dx * dx + dy * dy + dz * dz;
        double t = length2 == 0 ? 0 : ((p.X - a.X) * dx + (p.Y - a.Y) * dy + (p.Z - a.Z) * dz) / length2;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        double ex = p.X - (a.X + t * dx), ey = p.Y - (a.Y + t * dy), ez = p.Z - (a.Z + t * dz);
        return Math.Sqrt(ex * ex + ey * ey + ez * ez);
    }

    /// <summary>
    /// True when there are exactly 4 vertices whose edges alternate between horizontal (equal Z, some plan length)
    /// and vertical (same plan position, some height), in either winding, from any starting corner and at any plan
    /// angle. <paramref name="width"/> is the plan length of a horizontal edge.
    /// </summary>
    public static bool IsRectangle(IReadOnlyList<(double X, double Y, double Z)> vertices, out double width)
    {
        width = double.NaN;
        if (vertices.Count != 4) return false;
        for (int start = 0; start < 2; start++)
        {
            bool ok = true;
            for (int k = 0; k < 4 && ok; k++)
            {
                var a = vertices[(start + k) % 4];
                var b = vertices[(start + k + 1) % 4];
                double plan = Math.Sqrt((b.X - a.X) * (b.X - a.X) + (b.Y - a.Y) * (b.Y - a.Y));
                double rise = Math.Abs(b.Z - a.Z);
                ok = k % 2 == 0
                    ? rise <= ToleranceFeet && plan > ToleranceFeet
                    : plan <= ToleranceFeet && rise > ToleranceFeet;
            }
            if (!ok) continue;
            var p = vertices[start];
            var q = vertices[(start + 1) % 4];
            width = Math.Sqrt((q.X - p.X) * (q.X - p.X) + (q.Y - p.Y) * (q.Y - p.Y));
            return true;
        }
        return false;
    }

    /// <summary>
    /// Null when the wall's shape matches the request, else the problem sentence. With a readable sketch
    /// (<paramref name="actualSegments"/> not empty) its boundary must match the request within the tolerance.
    /// Without one only a rectangle is accepted, and only when <paramref name="locationLength"/> (NaN when the wall
    /// has no location curve) equals its width.
    /// </summary>
    public static string? DescribeShapeMismatch(IReadOnlyList<(double X, double Y, double Z)> requestedPolygon,
        IReadOnlyList<((double X, double Y, double Z) Start, (double X, double Y, double Z) End)> actualSegments,
        double locationLength)
    {
        if (actualSegments.Count > 0)
        {
            double deviation = BoundaryDeviation(requestedPolygon, actualSegments);
            return ExceedsTolerance(deviation) ? SketchProblem(deviation) : null;
        }
        if (!IsRectangle(requestedPolygon, out double width)) return NoSketchProblem();
        return ValuesMatch(width, locationLength) ? null : RectangleLengthProblem(width, locationLength);
    }

    // Complete failure texts. Numbers use the invariant culture with 4 decimals and a "ft" label.

    public static string FailureMessage(long wallTypeId, string problem)
        => string.Create(CultureInfo.InvariantCulture,
            $"The created wall does not match the requested profile (wall type {wallTypeId}): {problem} The wall was rolled back.");

    public static string StillConnectedProblem()
        => "The wall is still tied to a top level instead of having an unconnected height.";

    public static string ParameterProblem(string label, double requested, double actual)
        => $"{label} is {Fmt(actual)} ft after regeneration, but {Fmt(requested)} ft was requested.";

    public static string NoBoundingBoxProblem()
        => "Revit returned no bounding box for the wall, so its Z extent cannot be confirmed.";

    public static string SketchProblem(double deviation)
        => double.IsFinite(deviation)
            ? $"The profile sketch deviates from the requested boundary by up to {Fmt(deviation)} ft."
            : "The profile sketch cannot be compared with the requested boundary.";

    public static string NoSketchProblem()
        => "Revit kept no readable profile sketch, so the requested shape cannot be confirmed.";

    public static string RectangleLengthProblem(double requestedWidth, double actualLength)
        => $"Revit kept no readable profile sketch, and the wall is {Fmt(actualLength)} ft long, but the requested rectangle is {Fmt(requestedWidth)} ft wide.";

    private static string Fmt(double value)
        => double.IsFinite(value) ? value.ToString("0.0000", CultureInfo.InvariantCulture) : "unavailable";
}
