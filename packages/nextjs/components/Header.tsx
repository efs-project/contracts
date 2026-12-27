"use client";

import React, { useCallback, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bars3Icon, BugAntIcon, FolderIcon, GlobeAltIcon } from "@heroicons/react/24/outline";
import { DevWalletSwitcher } from "~~/components/DevWalletSwitcher";
import { FaucetStatus } from "~~/components/FaucetStatus";
import { FeedbackButton } from "~~/components/FeedbackButton";
import { InstantBurnerSession } from "~~/components/InstantBurnerSession";
import { NetworkSwitcher } from "~~/components/NetworkSwitcher";
import { SwitchTheme } from "~~/components/SwitchTheme";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-eth";
import { useHashRoute } from "~~/hooks/efs/useHashRoute";
import { useOutsideClick } from "~~/hooks/scaffold-eth";

type HeaderMenuLink = {
  label: string;
  href: string;
  icon?: React.ReactNode;
};

export const menuLinks: HeaderMenuLink[] = [
  {
    label: "Home",
    href: "/",
  },
  {
    label: "File Explorer",
    href: "/#/",
    icon: <FolderIcon className="h-4 w-4" />,
  },
  {
    label: "Networks",
    href: "/networks",
    icon: <GlobeAltIcon className="h-4 w-4" />,
  },
  {
    label: "Debug Contracts",
    href: "/debug",
    icon: <BugAntIcon className="h-4 w-4" />,
  },
  {
    label: "Debug Schemas",
    href: "/debug/schemas",
    icon: <BugAntIcon className="h-4 w-4" />,
  },
];

export const HeaderMenuLinks = () => {
  const pathname = usePathname();
  const route = useHashRoute();

  return (
    <>
      {menuLinks.map(({ label, href, icon }) => {
        // Home (`/`) and the explorer (`/#/…`) are one page told apart by the
        // URL fragment, so the fragment decides which of them is active.
        const isRootPage = href === "/" || href.startsWith("/#");
        const isActive = isRootPage
          ? pathname === "/" && (route !== null) === href.startsWith("/#")
          : pathname === href;
        const className = `${
          isActive ? "bg-secondary shadow-md text-white dark:text-base-content" : ""
        } hover:bg-secondary hover:shadow-md hover:text-white dark:hover:text-base-content focus:!bg-secondary active:!text-neutral py-1.5 px-3 text-sm rounded-full gap-2 grid grid-flow-col`;
        return (
          <li key={href}>
            {/* Plain anchors for the root page: next/link changes only the
                fragment with pushState, which fires no hashchange. */}
            {isRootPage ? (
              <a href={href} className={className}>
                {icon}
                <span>{label}</span>
              </a>
            ) : (
              <Link href={href} passHref className={className}>
                {icon}
                <span>{label}</span>
              </Link>
            )}
          </li>
        );
      })}
    </>
  );
};

/**
 * Site header
 */
export const Header = () => {
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const burgerMenuRef = useRef<HTMLDivElement>(null);
  useOutsideClick(
    burgerMenuRef,
    useCallback(() => setIsDrawerOpen(false), []),
  );

  return (
    <div className="sticky xl:static top-0 navbar bg-base-100 min-h-0 flex-shrink-0 justify-between z-20 shadow-md px-0 sm:px-2">
      <div className="navbar-start w-auto xl:w-1/2">
        <div className={`xl:hidden dropdown ${isDrawerOpen ? "dropdown-open" : ""}`} ref={burgerMenuRef}>
          <label
            tabIndex={0}
            className={`ml-1 btn btn-ghost ${isDrawerOpen ? "hover:bg-secondary" : "hover:bg-transparent"}`}
            onClick={() => {
              setIsDrawerOpen(prevIsOpenState => !prevIsOpenState);
            }}
          >
            <Bars3Icon className="h-1/2" />
          </label>
          {isDrawerOpen && (
            <ul
              tabIndex={0}
              className="menu menu-compact dropdown-content mt-3 p-2 shadow bg-base-100 rounded-box w-52 z-[110]"
              onClick={() => {
                setIsDrawerOpen(false);
              }}
            >
              <HeaderMenuLinks />
              <li>
                <FeedbackButton variant="menu" />
              </li>
            </ul>
          )}
        </div>
        <Link href="/" passHref className="hidden xl:flex items-center gap-2 ml-4 mr-6 shrink-0">
          <div className="relative h-10 w-[120px]">
            <Image
              alt="EFS — Ethereum File System"
              className="cursor-pointer"
              fill
              sizes="120px"
              style={{ objectFit: "contain" }}
              src="/efs-logo.png"
              priority
            />
          </div>
        </Link>
        <ul className="hidden xl:flex xl:flex-nowrap menu menu-horizontal px-1 gap-2">
          <HeaderMenuLinks />
        </ul>
      </div>
      <div className="navbar-end flex-grow mr-4 gap-2">
        <NetworkSwitcher />
        <DevWalletSwitcher />
        <FaucetStatus />
        <RainbowKitCustomConnectButton />
        <InstantBurnerSession />
        <FeedbackButton />
        <SwitchTheme />
      </div>
    </div>
  );
};
