import type { ReactNode } from 'react';

function Icon({ children, size = 22 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

type P = { size?: number };

/** The app's mark: a route that comes back to where it started. */
export function LogoMark({ size = 28 }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="9" fill="var(--accent)" />
      <path
        d="M11.5 9.2c3-1.9 8.300-1.800 10.800 1.300 2.700 3.300 2.100 8.600-1.500 11.300-3.300 2.500-8.400 2.100-10.800-1-1.800-2.300-2.200-5.400-1.100-8"
        fill="none"
        stroke="var(--accent-ink)"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <circle cx="11.5" cy="9.2" r="2.5" fill="var(--accent-ink)" />
    </svg>
  );
}

export const IconRuns = (p: P) => (
  <Icon {...p}>
    <path d="M8 6h12M8 12h12M8 18h12" />
    <circle cx="4" cy="6" r="0.6" fill="currentColor" />
    <circle cx="4" cy="12" r="0.6" fill="currentColor" />
    <circle cx="4" cy="18" r="0.6" fill="currentColor" />
  </Icon>
);

export const IconStats = (p: P) => (
  <Icon {...p}>
    <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
  </Icon>
);

export const IconPlus = (p: P) => (
  <Icon {...p}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);

export const IconMinus = (p: P) => (
  <Icon {...p}>
    <path d="M5 12h14" />
  </Icon>
);

export const IconSettings = (p: P) => (
  <Icon {...p}>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <circle cx="15" cy="7" r="2" />
    <circle cx="9" cy="17" r="2" />
  </Icon>
);

export const IconClose = (p: P) => (
  <Icon {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Icon>
);

export const IconFit = (p: P) => (
  <Icon {...p}>
    <path d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4" />
    <circle cx="12" cy="12" r="2.5" />
  </Icon>
);

export const IconLocate = (p: P) => (
  <Icon {...p}>
    <path d="M20.5 3.5L3.8 10.300l6.700 3.200 3.200 6.700z" />
  </Icon>
);

export const IconRoutes = (p: P) => (
  <Icon {...p}>
    <path d="M6 18c-2-3 1-5 4-5s7-1 6-5" />
    <circle cx="6" cy="18.500" r="1.800" />
    <circle cx="16.500" cy="6" r="1.800" />
  </Icon>
);

export const IconHeat = (p: P) => (
  <Icon {...p}>
    <circle cx="9.500" cy="10" r="5.500" />
    <circle cx="14.500" cy="14" r="5.500" />
  </Icon>
);

export const IconSun = (p: P) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M5.300 18.700l1.400-1.400M17.300 6.700l1.400-1.400" />
  </Icon>
);

export const IconMoon = (p: P) => (
  <Icon {...p}>
    <path d="M20 14.500A8 8 0 0 1 9.500 4a8 8 0 1 0 10.500 10.500z" />
  </Icon>
);

export const IconChevronLeft = (p: P) => (
  <Icon {...p}>
    <path d="M15 5l-7 7 7 7" />
  </Icon>
);

export const IconChevronRight = (p: P) => (
  <Icon {...p}>
    <path d="M9 5l7 7-7 7" />
  </Icon>
);

export const IconTrash = (p: P) => (
  <Icon {...p}>
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12.500h10L18 7M9 7V4h6v3" />
  </Icon>
);

export const IconExternal = (p: P) => (
  <Icon {...p}>
    <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
  </Icon>
);

export const IconUpload = (p: P) => (
  <Icon {...p}>
    <path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4" />
  </Icon>
);

export const IconDownload = (p: P) => (
  <Icon {...p}>
    <path d="M12 4v12M7 11l5 5 5-5M4 20h16" />
  </Icon>
);

export const IconCheck = (p: P) => (
  <Icon {...p}>
    <path d="M5 12.500l4.500 4.500L19 7.500" />
  </Icon>
);

export const IconLoop = (p: P) => (
  <Icon {...p}>
    <path d="M8.500 5.200a8 8 0 1 1-3.800 4.300" />
    <circle cx="8.500" cy="5.200" r="1.600" fill="currentColor" />
  </Icon>
);

export const IconEyeOff = (p: P) => (
  <Icon {...p}>
    <path d="M4 4l16 16M9.900 5.300A9.800 9.800 0 0 1 12 5c5 0 8.500 4.500 9.500 7a13 13 0 0 1-2.700 3.800M6.300 6.800A13 13 0 0 0 2.500 12c1 2.500 4.500 7 9.500 7a9.500 9.500 0 0 0 4.300-1" />
    <path d="M9.900 10a3 3 0 0 0 4.200 4.200" />
  </Icon>
);

export const IconEye = (p: P) => (
  <Icon {...p}>
    <path d="M2.500 12c1-2.500 4.500-7 9.500-7s8.500 4.500 9.500 7c-1 2.500-4.500 7-9.500 7s-8.500-4.500-9.500-7z" />
    <circle cx="12" cy="12" r="3" />
  </Icon>
);

export const IconSync = (p: P) => (
  <Icon {...p}>
    <path d="M20 5v5h-5M4 19v-5h5" />
    <path d="M19.400 10A8 8 0 0 0 5.300 8M4.600 14a8 8 0 0 0 14.100 2" />
  </Icon>
);

export const IconInfo = (p: P) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5.500" />
    <circle cx="12" cy="7.800" r="0.700" fill="currentColor" />
  </Icon>
);
